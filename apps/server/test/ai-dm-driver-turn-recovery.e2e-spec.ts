import request from 'supertest';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';
import { sql } from 'drizzle-orm';
import { DB } from '../src/db/db.module';
import { AiProviderError } from '../src/modules/ai-dm/providers/errors';
import type { MockAiProvider } from '../src/modules/ai-dm/providers/mock-provider';
import { AiDriverService } from '../src/modules/ai-driver/ai-driver.service';
import { AI_PROVIDER_RESOLVER, ConfigAiProviderResolver, type AiProviderResolver } from '../src/modules/ai-driver/ai-provider-resolver';
import { AiProviderConfigService } from '../src/modules/ai-provider-config/ai-provider-config.service';
import { CharactersService } from '../src/modules/characters/characters.service';

/**
 * #2232 — one failed AI action must not end the turn, and Retry must not repeat changes that were
 * already made.
 */
describe('ai-dm driver — turn recovery (#2232, e2e)', () => {
  let h: AiEvalHarness;

  beforeAll(async () => {
    h = await createAiEvalHarness({ model: 'recovery-model' });
    await h.enableExperimental();
  });
  beforeEach(() => h.resetMock());
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => h.close());

  const seat = { mode: 'driver' as const, approveChanges: false, tokenBudget: 1_000_000 };
  const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: args });
  const BAD = { text: '', toolCalls: [call('bad', 'no_such_tool', {})] };

  async function table(name: string): Promise<{ campaignId: number; characterId: number }> {
    const campaignId = await h.createCampaign(name);
    await h.configureSeat(campaignId, seat);
    const res = await request(h.server)
      .post(`/api/v1/campaigns/${campaignId}/characters`)
      .set(dm)
      .send({ name: 'Mira', hpCurrent: 20, hpMax: 20, ownerUserId: 'ai-eval-player' });
    expect(res.status).toBe(201);
    return { campaignId, characterId: res.body.id };
  }
  const hp = async (id: number): Promise<number> =>
    (await request(h.server).get(`/api/v1/characters/${id}`).set(dm)).body.hpCurrent;
  const trap = (characterId: number, id = 'trap') => call(id, 'update_character_hp', { characterId, delta: -5 });
  /** What the model was sent on its nth call since the last reset, plus what followed in that turn. */
  const sent = (n: number): string => JSON.stringify(h.mock.received[n].messages);
  const OUTAGE = { text: '', throwError: new AiProviderError('auth', 'mock: provider down', { provider: 'mock' }) };
  type Row = Record<string, unknown>;
  const db = () => h.ctx.app.get(DB) as { run(q: unknown): void; get(q: unknown): Row };
  const post = (campaignId: number, path: string, body: Record<string, unknown> = {}) =>
    request(h.server).post(`/api/v1/campaigns/${campaignId}/${path}`).set(dm).send(body);
  /** Run `act` when the model is asked for the nth time from now, before it answers. */
  function onCall(nth: number, act: () => Promise<unknown>): void {
    const real = h.mock.stream.bind(h.mock);
    let calls = 0;
    const stream: MockAiProvider['stream'] = async function* (req, opts) {
      if (++calls === nth) await act();
      yield* real(req, opts);
    };
    jest.spyOn(h.mock, 'stream').mockImplementation(stream);
  }
  /** Drop everything held in memory, as a restart does. */
  function restart(campaignId: number): void {
    const driver = h.ctx.app.get(AiDriverService) as unknown as Record<string, Map<number, unknown> | undefined>;
    for (const key of ['sessions', 'lastInputs', 'turnJournals']) driver[key]?.delete(campaignId);
  }

  async function fight(campaignId: number): Promise<{ encounterId: number; targetId: number; strike: Record<string, unknown> }> {
    const action = {
      name: 'Practice Strike',
      kind: 'melee',
      toHit: '',
      damage: '1 bludgeoning',
      notes: '',
      spec: {
        mode: 'save',
        save: { ability: 'DEX', dc: { kind: 'fixed', dc: 1 } },
        cost: { slot: 'action', count: 1 },
        targets: { count: 1, allow: 'any' },
        outcomes: { failure: { damage: [{ flat: 6, type: 'bludgeoning' }] }, success: { halfDamage: true } },
      },
    };
    const ids: number[] = [];
    for (const body of [{ name: 'Actor', actions: [action] }, { name: 'Target' }]) {
      const res = await request(h.server)
        .post(`/api/v1/campaigns/${campaignId}/characters`)
        .set(dm)
        .send({ stats: { DEX: 10 }, ac: 12, hpCurrent: 10, hpMax: 10, ownerUserId: 'ai-eval-player', ...body });
      ids.push(res.body.id);
    }
    const enc = await request(h.server)
      .post(`/api/v1/campaigns/${campaignId}/encounters`)
      .set(dm)
      .send({ name: 'Practice', hidden: false });
    const encounterId = enc.body.id as number;
    const find = (characterId: number): number =>
      enc.body.combatants.find((c: { characterId: number }) => c.characterId === characterId).id;
    const [actorCombatantId, targetId] = ids.map(find);
    await request(h.server).post(`/api/v1/encounters/${encounterId}/roll-initiative`).set(dm);
    await request(h.server).post(`/api/v1/encounters/${encounterId}/start`).set(dm);
    return {
      encounterId,
      targetId,
      strike: { encounterId, actorCombatantId, actionIndex: 0, targetIds: [targetId], commit: true },
    };
  }
  const combatantHp = async (encounterId: number, id: number): Promise<number> =>
    (await request(h.server).get(`/api/v1/encounters/${encounterId}`).set(dm)).body.combatants.find(
      (c: { id: number }) => c.id === id,
    ).hpCurrent;

  it('gives a failed action back to the AI, which corrects it in the same turn', async () => {
    const { campaignId, characterId } = await table('Corrected mistake');
    h.script(
      { text: 'A dart flies out.', toolCalls: [call('a', 'update_character_hp', { characterId })] },
      { text: '', toolCalls: [trap(characterId)] },
      { text: 'The dart grazes Mira.' },
    );
    const res = await h.sendMessage(campaignId, { input: 'I open the chest.' });
    expect(res.body.stopReason).toBe('complete');
    expect(res.body.narration).toBe('The dart grazes Mira.');
    expect(res.body.toolCalls.map((t: { isError: boolean }) => t.isError)).toEqual([true, false]);
    expect(sent(1)).toContain('Pass exactly one of delta or set');
    expect(await hp(characterId)).toBe(15);
    expect((await h.getDriverSession(campaignId)).body.state).toBe('running');
    h.assertScriptDrained();
  });

  it('stops after three failed steps in a row, and progress starts the count again', async () => {
    const { campaignId, characterId } = await table('Repeated failures');
    h.script(BAD, BAD, BAD);
    const stopped = await h.sendMessage(campaignId, { input: 'I search the room.' });
    expect(stopped.body).toMatchObject({ stopReason: 'tool_error', steps: 3 });
    expect((await h.getDriverSession(campaignId)).body).toMatchObject({
      state: 'awaiting_players',
      stuck: { reason: 'tool_error', detail: expect.stringContaining('several') },
    });

    // A normal message clears the stuck state; nobody has to press Retry first.
    h.script(BAD, BAD, { text: '', toolCalls: [trap(characterId)] }, BAD, BAD, { text: 'You find a loose stone.' });
    const next = await h.sendMessage(campaignId, { input: 'I look again.' }, player);
    expect(next.body).toMatchObject({ stopReason: 'complete', steps: 6 });
    expect((await h.getDriverSession(campaignId)).body).toMatchObject({ state: 'running', stuck: null });
    h.assertScriptDrained();
  });

  it('keeps the step limit while the AI is recovering', async () => {
    const { campaignId } = await table('Step limit');
    h.script(BAD, BAD);
    const res = await h.sendMessage(campaignId, { input: 'Go on.', maxSteps: 2 });
    expect(res.body).toMatchObject({ stopReason: 'max_steps', steps: 2 });
    h.assertScriptDrained();
  });

  it('does not put a hidden name from a failed DM-level action in front of the AI', async () => {
    const { campaignId, characterId } = await table('Safe errors');
    const { ConflictException } = await import('@nestjs/common');
    jest
      .spyOn(h.ctx.app.get(CharactersService), 'patchHp')
      .mockRejectedValueOnce(new ConflictException('Encounter "Vashra the Hidden Lich" holds this character'));
    h.script({ text: '', toolCalls: [trap(characterId)] }, { text: 'Nothing happens.' });
    const res = await h.sendMessage(campaignId, { input: 'I open the chest.' });
    expect(res.body.stopReason).toBe('complete');
    expect(sent(1)).toContain('conflict');
    expect(sent(1)).toContain('Read the current state');
    expect(sent(1)).not.toContain('Vashra');
  });

  it('Retry carries on from the completed steps and never repeats a change, also after a restart', async () => {
    const { campaignId, characterId } = await table('Retry');
    h.script({ text: 'A dart flies out.', toolCalls: [trap(characterId)] }, BAD, BAD, BAD);
    expect((await h.sendMessage(campaignId, { input: 'I open the chest.' })).body.stopReason).toBe('tool_error');
    expect(await hp(characterId)).toBe(15);

    // The model is told what is done. One that ignores it still cannot repeat the change.
    h.resetMock();
    h.script({ text: '', toolCalls: [trap(characterId, 'again')] }, BAD, BAD, BAD);
    await h.lever(campaignId, 'nudge', {}, player);
    expect(sent(0)).toContain('Carry on from an earlier attempt');
    expect(sent(0)).toContain('update_character_hp: done');
    expect(sent(1)).toContain('not_repeated');
    expect(await hp(characterId)).toBe(15);

    restart(campaignId);
    h.resetMock();
    h.script({ text: '', toolCalls: [trap(characterId, 'third')] }, { text: 'The dart hits Mira for 5.' });
    const res = await h.lever(campaignId, 'nudge', { hint: 'Finish the scene.' }, player);
    expect(res.body.stopReason).toBe('complete');
    expect(sent(0)).toContain('update_character_hp: done');
    expect(await hp(characterId)).toBe(15);
    expect((await h.getAudit(campaignId)).body.map((e: { action: string }) => e.action)).toContain(
      'ai-dm.driver.repeat_skipped',
    );
    // The record holds DM-level detail, so no member can read it from the session.
    expect(JSON.stringify((await h.getDriverSession(campaignId)).body)).not.toContain('"steps"');

    // The same change is fine again for a NEW message.
    h.resetMock();
    h.script({ text: '', toolCalls: [trap(characterId)] }, { text: 'A second dart hits.' });
    await h.sendMessage(campaignId, { input: 'I open the second chest.' });
    expect(sent(0)).not.toContain('Carry on from an earlier attempt');
    expect(await hp(characterId)).toBe(10);
  });

  it('tells the AI what it already did when a new message follows a stopped turn', async () => {
    const { campaignId, characterId } = await table('Go on');
    h.script({ text: 'A dart flies out.', toolCalls: [trap(characterId)] }, BAD, BAD, BAD);
    await h.sendMessage(campaignId, { input: 'I open the chest.' });
    h.resetMock();
    h.script({ text: 'The dart has hit Mira. The chest is open.' }, { text: 'It is dark.' });
    await h.sendMessage(campaignId, { input: 'Go on.' }, player);
    expect(sent(0)).toContain('It may have stopped early');
    expect(sent(0)).toContain('update_character_hp: done');
    await h.sendMessage(campaignId, { input: 'I look inside.' }, player);
    expect(sent(1)).not.toContain('It may have stopped early');
  });

  it('refuses a retry when the table has moved on to another message', async () => {
    const { campaignId } = await table('Moved on');
    h.script({ text: 'One.' });
    await h.sendMessage(campaignId, { input: 'a' });
    await expect(
      h.ctx.app
        .get(AiDriverService)
        .runTurn(campaignId, { id: 'ai-eval-dm', name: 'DM', serverRole: 'user' }, 'old', { replayOf: 'older-turn' }),
    ).rejects.toThrow('moved on');
    expect(h.mock.received).toHaveLength(1);
  });

  it('treats a change with an unknown result as possibly made', async () => {
    const { campaignId, characterId } = await table('Unknown outcome');
    const characters = h.ctx.app.get(CharactersService);
    const real = characters.patchHp.bind(characters);
    jest.spyOn(characters, 'patchHp').mockImplementationOnce(async (...args) => {
      await real(...args);
      throw new Error('connection lost near the Hidden Lair');
    });
    h.script(
      { text: '', toolCalls: [trap(characterId)] },
      { text: '', toolCalls: [trap(characterId, 'blind-repeat')] },
      { text: '' },
    );
    await h.sendMessage(campaignId, { input: 'I open the chest.' });
    expect(sent(1)).toContain('may or may not have taken effect');
    expect(sent(1)).not.toContain('Hidden Lair');
    expect(sent(2)).toContain('not_repeated');
    expect(await hp(characterId)).toBe(15);

    restart(campaignId);
    h.resetMock();
    h.script({ text: '', toolCalls: [trap(characterId)] }, { text: 'The dart hit Mira.' });
    await h.lever(campaignId, 'nudge', {}, player);
    expect(sent(0)).toContain('result unknown');
    expect(await hp(characterId)).toBe(15);
  });

  it('tells the AI to check first when an older version left no record of its steps', async () => {
    const { campaignId, characterId } = await table('Upgrade');
    h.script(BAD, BAD, BAD);
    await h.sendMessage(campaignId, { input: 'I open the chest.' });
    db().run(
      sql`UPDATE ai_driver_control_state SET last_turn_actions = NULL WHERE campaign_id = ${campaignId}`,
    );
    restart(campaignId);
    h.resetMock();
    h.script({ text: 'The chest is open.' });
    await h.lever(campaignId, 'nudge', {}, player);
    expect(sent(0)).toContain('Read the current state before you change anything');
    expect(await hp(characterId)).toBe(20);
  });

  it('answers a repeated roll with the first result, then lets the AI roll again', async () => {
    const { campaignId } = await table('Dice');
    const roll = call('roll', 'roll_dice', { campaignId, expr: '1d20' });
    h.script({ text: '', toolCalls: [roll] }, BAD, BAD, BAD);
    await h.sendMessage(campaignId, { input: 'I pick the lock.' });
    h.resetMock();
    h.script({ text: '', toolCalls: [roll] }, { text: '', toolCalls: [roll] }, { text: 'The lock opens.' });
    const res = await h.lever(campaignId, 'nudge', {}, player);
    expect(sent(1)).toContain('not_repeated');
    expect(res.body.toolCalls).toEqual([{ name: 'roll_dice', isError: false, proposed: false }]);
  });

  describe('with a DM in the loop', () => {
    it('leaves a step alone when a person has undone it', async () => {
      const { campaignId } = await table('Undone');
      const { encounterId, targetId, strike } = await fight(campaignId);
      h.script({ text: '', toolCalls: [call('hit', 'resolve_action', strike)] }, BAD, BAD, BAD);
      await h.sendMessage(campaignId, { input: 'I strike.' });
      expect(await combatantHp(encounterId, targetId)).toBeLessThan(10);
      const undo = await request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/undo`).set(dm).send({});
      expect(undo.status).toBe(201);

      h.resetMock();
      h.script({ text: '', toolCalls: [call('hit2', 'resolve_action', strike)] }, { text: 'The strike is taken back.' });
      await h.lever(campaignId, 'nudge', {}, player);
      expect(sent(0)).toContain('then undone by someone');
      expect(await combatantHp(encounterId, targetId)).toBe(10);
    });

    it('neither counts a waiting approval as a failure nor asks for it twice', async () => {
      const { campaignId } = await table('Approval');
      const { encounterId, targetId } = await fight(campaignId);
      const remove = call('remove', 'remove_combatant', { encounterId, combatantId: targetId });
      h.script(BAD, BAD, { text: '', toolCalls: [remove] }, BAD, BAD, { text: '' });
      const first = await h.sendMessage(campaignId, { input: 'I flee.' });
      expect(first.body.stopReason).toBe('complete');

      const pending = async (): Promise<Array<{ id: string }>> =>
        (await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmations`).set(dm)).body;
      h.resetMock();
      h.script({ text: '', toolCalls: [{ ...remove, id: 'remove-again' }] }, { text: '' });
      await h.lever(campaignId, 'nudge', {}, player);
      expect(sent(0)).toContain('waiting for the DM to approve it');
      expect(await pending()).toHaveLength(1);

      const [{ id }] = await pending();
      await request(h.server)
        .post(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmation`)
        .set(dm)
        .send({ action: 'reject', confirmationId: id });
      h.resetMock();
      h.script({ text: '', toolCalls: [{ ...remove, id: 'remove-third' }] }, { text: 'The fight goes on.' });
      await h.lever(campaignId, 'nudge', {}, player);
      expect(sent(0)).toContain('turned down by the DM');
      expect(await pending()).toHaveLength(0);
    });

    it('does not repeat a change the DM approved after the turn ended', async () => {
      const { campaignId } = await table('Approved later');
      const { encounterId, targetId } = await fight(campaignId);
      const remove = call('remove', 'remove_combatant', { encounterId, combatantId: targetId });
      h.script({ text: '', toolCalls: [remove] }, { text: '' });
      await h.sendMessage(campaignId, { input: 'It runs away.' });
      const waiting = await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmations`).set(dm);
      const ok = await request(h.server)
        .post(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmation`)
        .set(dm)
        .send({ action: 'approve', confirmationId: waiting.body[0].id });
      expect(ok.body.result.isError).toBe(false);

      restart(campaignId);
      h.resetMock();
      h.script({ text: '', toolCalls: [{ ...remove, id: 'remove2' }] }, { text: 'It is gone.' });
      await h.lever(campaignId, 'nudge', {}, player);
      expect(sent(0)).toContain('remove_combatant: done');
      const after = await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmations`).set(dm);
      expect(after.body).toHaveLength(0);
    });
  });

  describe('when a turn did not finish', () => {
    const TOLD = 'It may have stopped early';

    it('tells every later message, and its Retry, until one turn finishes', async () => {
      const { campaignId, characterId } = await table('Outage twice');
      h.script({ text: '', toolCalls: [trap(characterId)] }, OUTAGE, OUTAGE);
      expect((await h.sendMessage(campaignId, { input: 'I open the chest.' })).body.stopReason).toBe('provider_error');
      await h.sendMessage(campaignId, { input: 'Go on.' }, player);
      expect(sent(2)).toContain(TOLD);
      restart(campaignId);

      h.resetMock();
      h.script({ text: '', toolCalls: [call('door', 'update_character_hp', { characterId, delta: -1 })] }, OUTAGE);
      await h.lever(campaignId, 'nudge', {}, player);
      expect(sent(0)).toContain(TOLD);
      expect(sent(0)).not.toContain('Carry on from an earlier attempt');
      expect(await hp(characterId)).toBe(14);

      // Both lists now, and only the message's own step blocks a repeat.
      h.resetMock();
      h.script(
        { text: '', toolCalls: [call('door2', 'update_character_hp', { characterId, delta: -1 })] },
        { text: 'The dart has hit Mira, and the door scrapes them.' },
        { text: 'It is dark.' },
      );
      await h.lever(campaignId, 'nudge', {}, player);
      expect(sent(0)).toContain(TOLD);
      expect(sent(0)).toContain('Carry on from an earlier attempt');
      expect(sent(1)).toContain('not_repeated');
      expect(await hp(characterId)).toBe(14);
      await h.sendMessage(campaignId, { input: 'I look inside.' }, player);
      expect(sent(2)).not.toContain(TOLD);
    });

    it.each<[string, (id: number) => Promise<unknown>, (id: number) => Promise<unknown>]>([
      ['a pause', (id) => post(id, 'ai-dm/pause', { paused: true }), (id) => h.lever(id, 'resume')],
      [
        'a takeover',
        (id) => h.lever(id, 'grant-takeover'),
        (id) => h.lever(id, 'handback', { note: 'Yours again.' }),
      ],
      [
        'a safety hold',
        (id) => post(id, 'safety/hold'),
        async (id) => {
          await post(id, 'safety/release', { recovery: 'resume' });
          await h.lever(id, 'resume');
        },
      ],
    ])('tells the next message after %s in mid-turn', async (_name, stop, goOn) => {
      const { campaignId, characterId } = await table('Stopped by people');
      h.script({ text: '', toolCalls: [trap(characterId)] }, { text: 'never shown' });
      onCall(2, () => stop(campaignId));
      expect((await h.sendMessage(campaignId, { input: 'I open the chest.' })).body.stopReason).toBe('frozen');
      await goOn(campaignId);
      h.resetMock();
      h.script({ text: 'The dart has hit Mira.' });
      const next = await h.sendMessage(campaignId, { input: 'Go on.' }, player);
      expect(next.body.stopReason).toBe('complete');
      expect(sent(0)).toContain(TOLD);
      expect(sent(0)).toContain('update_character_hp: done');
      expect(await hp(characterId)).toBe(15);
    });

    it('tells the next message after a crash, also when a session is ended and started in between', async () => {
      const { campaignId, characterId } = await table('Crash');
      let row: Row = {};
      h.script({ text: '', toolCalls: [trap(characterId)] }, { text: 'lost in the crash' });
      onCall(2, async () => {
        row = db().get(sql`SELECT * FROM ai_driver_control_state WHERE campaign_id = ${campaignId}`);
      });
      await h.sendMessage(campaignId, { input: 'I open the chest.' });
      // Put back what was on disk at that moment, which is what a crash leaves behind.
      expect(row.status).toBe('running');
      for (const [column, value] of Object.entries(row)) {
        db().run(sql`UPDATE ai_driver_control_state SET ${sql.identifier(column)} = ${value} WHERE campaign_id = ${campaignId}`);
      }
      restart(campaignId);
      expect((await h.getDriverSession(campaignId)).body.state).toBe('paused');
      await h.lever(campaignId, 'resume');

      h.resetMock();
      h.script({ text: 'Goodbye.' }, { text: 'Welcome back.' }, { text: 'The dart has hit Mira.' });
      expect((await post(campaignId, 'ai-dm/wrap-up')).status).toBe(201);
      expect((await post(campaignId, 'ai-dm/start-session')).status).toBe(201);
      await h.sendMessage(campaignId, { input: 'Go on.' }, player);
      expect(sent(2)).toContain(TOLD);
      expect(sent(2)).toContain('update_character_hp: done');
      expect(await hp(characterId)).toBe(15);
    });

    it('tells a message that was already waiting in the queue', async () => {
      const { campaignId, characterId } = await table('Queued');
      h.script({ text: '', toolCalls: [trap(characterId)] }, OUTAGE, { text: 'The dart has hit Mira.' });
      let queued: Promise<request.Response> | undefined;
      onCall(2, async () => {
        queued = h.sendMessage(campaignId, { input: 'Go on.' }, player).then((r) => r);
        const queues = (h.ctx.app.get(AiDriverService) as unknown as { actionQueues: Map<number, unknown[]> }).actionQueues;
        for (let i = 0; i < 200 && !queues.get(campaignId)?.length; i++) await new Promise((r) => setTimeout(r, 10));
      });
      await h.sendMessage(campaignId, { input: 'I open the chest.' });
      expect((await queued)?.body.stopReason).toBe('complete');
      expect(sent(2)).toContain(TOLD);
      expect(await hp(characterId)).toBe(15);
    });

    it('makes no more calls once the campaign is archived in mid-turn', async () => {
      const { campaignId, characterId } = await table('Archived');
      h.script({ text: '', toolCalls: [trap(characterId)] }, { text: '', toolCalls: [trap(characterId)] }, { text: 'no' });
      onCall(2, () => request(h.server).patch(`/api/v1/campaigns/${campaignId}`).set(dm).send({ status: 'paused' }));
      expect((await h.sendMessage(campaignId, { input: 'I open the chest.' })).body.stopReason).toBe('cancelled');
      expect(h.mock.received).toHaveLength(2);
      expect(await hp(characterId)).toBe(15);
    });
  });

  describe('taking a step back', () => {
    const act = (id: string, name: string, args: Record<string, unknown>) => ({ text: '', toolCalls: [call(id, name, args)] });
    const lastChain = (): string =>
      (db().get(sql`SELECT id FROM action_apply_chains ORDER BY rowid DESC LIMIT 1`) as { id: string }).id;
    const undo = (encounterId: number, strike: Record<string, unknown>, chainId: string) =>
      act('undo', 'undo_action', { encounterId, actorCombatantId: strike.actorCombatantId, chainId });

    it('Flag: an action the AI undid itself runs again at once, but only once', async () => {
      const { campaignId } = await table('Undo and redo');
      const { encounterId, targetId, strike } = await fight(campaignId);
      h.script(act('hit', 'resolve_action', strike), { text: 'The strike lands.' });
      await h.sendMessage(campaignId, { input: 'I strike.' });
      const hurt = await combatantHp(encounterId, targetId);
      expect(hurt).toBeLessThan(10);

      const chain = lastChain();
      h.script(
        undo(encounterId, strike, chain),
        act('redo', 'resolve_action', strike),
        act('redo2', 'resolve_action', strike),
        { text: 'It still lands.' },
      );
      h.mock.clearReceived();
      await h.lever(campaignId, 'flag', { objection: 'That should be rolled again.' }, player);
      // The AI needs the chain id to undo its own action. One of its two redo calls is refused.
      const notes = h.mock.received[0].messages.find((m) => m.content?.includes('Carry on from an earlier attempt'));
      expect(notes?.content).toContain(chain);
      expect(sent(3).split('not_repeated')).toHaveLength(2);
      expect(await combatantHp(encounterId, targetId)).toBe(hurt);

      // The redone step counts from now on, also for a plain Retry.
      h.script(act('again', 'resolve_action', strike), { text: 'Done.' });
      await h.lever(campaignId, 'nudge', {}, player);
      expect(await combatantHp(encounterId, targetId)).toBe(hurt);
    });

    it('Flag: a step reversed with an opposite change runs again when it is sent a second time', async () => {
      const { campaignId, characterId } = await table('Opposite change');
      h.script({ text: '', toolCalls: [trap(characterId)] }, { text: 'A dart hits.' });
      await h.sendMessage(campaignId, { input: 'I open the chest.' });
      expect(await hp(characterId)).toBe(15);
      h.resetMock();
      h.script(
        act('back', 'update_character_hp', { characterId, delta: 5 }),
        { text: '', toolCalls: [trap(characterId, 't1')] },
        { text: '', toolCalls: [trap(characterId, 't2')] },
        { text: '', toolCalls: [trap(characterId, 't3')] },
        { text: '', toolCalls: [trap(characterId, 't4')] },
        { text: 'The dart does hit.' },
      );
      await h.lever(campaignId, 'flag', { objection: 'I dodged.' }, player);
      expect(sent(2)).toContain('send this same call again');
      expect(await hp(characterId)).toBe(15);
      h.assertScriptDrained();
    });

    it('Flag: the redo is queued too when the DM approves each action', async () => {
      const { campaignId, characterId } = await table('Opposite change, approved');
      expect((await post(campaignId, 'ai-dm/collaborative', { enabled: true })).status).toBe(200);
      const waiting = async (): Promise<Array<{ id: string }>> =>
        (await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmations`).set(dm)).body;
      const approveAll = async (): Promise<void> => {
        for (const { id } of await waiting()) {
          await post(campaignId, 'ai-dm/tool-confirmation', { action: 'approve', confirmationId: id });
        }
      };
      h.script({ text: '', toolCalls: [trap(characterId)] }, { text: 'A dart hits.' });
      await h.sendMessage(campaignId, { input: 'I open the chest.' });
      await approveAll();
      expect(await hp(characterId)).toBe(15);

      const again = (id: string) => ({ text: '', toolCalls: [trap(characterId, id)] });
      h.script(act('back', 'update_character_hp', { characterId, delta: 5 }), again('t1'), again('t2'), again('t3'), {
        text: 'The dart does hit.',
      });
      await h.lever(campaignId, 'flag', { objection: 'I dodged.' }, player);
      expect(await waiting()).toHaveLength(2);
      h.script(again('r1'), again('r2'), { text: 'It hits.' });
      await h.lever(campaignId, 'nudge', {}, player);
      expect(await waiting()).toHaveLength(2);
      await approveAll();
      expect(await hp(characterId)).toBe(15);

      h.script(again('r3'), again('r4'), { text: 'It hits.' });
      await h.lever(campaignId, 'nudge', {}, player);
      expect(await waiting()).toHaveLength(0);
    });

    describe('when a DM approves every change', () => {
      const waiting = async (campaignId: number): Promise<Array<{ id: string; tool: string }>> =>
        (await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmations`).set(dm)).body;
      /** Approve the one waiting change. */
      const approve = async (campaignId: number, tool: string): Promise<{ isError: boolean; text: string }> => {
        const queue = await waiting(campaignId);
        expect(queue.map((c) => c.tool)).toEqual([tool]);
        const res = await post(campaignId, 'ai-dm/tool-confirmation', { action: 'approve', confirmationId: queue[0].id });
        return res.body.result;
      };
      /** A strike that was approved, disputed, and whose undo now waits. */
      async function disputedStrike(name: string) {
        const { campaignId } = await table(name);
        const { encounterId, targetId, strike } = await fight(campaignId);
        expect((await post(campaignId, 'ai-dm/collaborative', { enabled: true })).status).toBe(200);
        h.script(act('hit', 'resolve_action', strike), { text: 'She swings.' });
        await h.sendMessage(campaignId, { input: 'I strike.' });
        expect((await approve(campaignId, 'resolve_action')).isError).toBe(false);
        expect(await combatantHp(encounterId, targetId)).toBeLessThan(10);
        h.script(undo(encounterId, strike, lastChain()), { text: 'Let me take that back.' });
        await h.lever(campaignId, 'flag', { objection: 'That should be rolled again.' }, player);
        h.resetMock();
        const retry = async (): Promise<void> => {
          h.script(act('redo', 'resolve_action', strike), { text: 'She swings again.' });
          expect((await h.lever(campaignId, 'nudge', {}, player)).status).toBe(201);
        };
        return { campaignId, targetHp: () => combatantHp(encounterId, targetId), retry };
      }

      it('Retry asks for the new strike after the DM approved the undo', async () => {
        const { campaignId, targetHp, retry } = await disputedStrike('Approved undo');
        expect((await approve(campaignId, 'undo_action')).isError).toBe(false);
        expect(await targetHp()).toBe(10);

        await retry();
        expect(sent(0)).toContain('resolve_action: done, then taken back by you');
        expect(sent(0)).not.toContain('undone by someone');
        expect((await approve(campaignId, 'resolve_action')).isError).toBe(false);
        expect(await targetHp()).toBeLessThan(10);
      });

      it('Retry leaves the strike undone when a person was faster and the approved undo failed', async () => {
        const { campaignId, targetHp, retry } = await disputedStrike('Failed undo');
        expect((await post(campaignId, 'ai-dm/undo')).status).toBe(201);
        expect((await approve(campaignId, 'undo_action')).isError).toBe(true);

        await retry();
        expect(sent(0)).toContain('resolve_action: done, then undone by someone');
        expect(await waiting(campaignId)).toHaveLength(0);
        expect(await targetHp()).toBe(10);
      });

      it('Retry can end the turn again after the DM approved undo_turn', async () => {
        const { campaignId } = await table('Approved undo_turn');
        const { encounterId } = await fight(campaignId);
        await post(campaignId, 'ai-dm/collaborative', { enabled: true });
        h.script(act('next', 'next_turn', { encounterId }), { text: 'Next.' });
        await h.sendMessage(campaignId, { input: 'I am done.' });
        expect((await approve(campaignId, 'next_turn')).isError).toBe(false);
        h.script(act('back', 'undo_turn', { encounterId }), { text: 'Back.' });
        await h.lever(campaignId, 'flag', { objection: 'I was not done.' }, player);
        expect((await approve(campaignId, 'undo_turn')).isError).toBe(false);

        // Like a roll, the first repeat is answered with the earlier result and the second one counts.
        h.script(act('n1', 'next_turn', { encounterId }), act('n2', 'next_turn', { encounterId }), { text: 'Next.' });
        await h.lever(campaignId, 'nudge', {}, player);
        expect((await approve(campaignId, 'next_turn')).isError).toBe(false);
      });
    });

    it('Flag: nothing runs again when the AI changed nothing else', async () => {
      const { campaignId, characterId } = await table('Stubborn');
      h.script({ text: '', toolCalls: [trap(characterId)] }, { text: 'A dart hits.' });
      await h.sendMessage(campaignId, { input: 'I open the chest.' });
      const again = { text: '', toolCalls: [trap(characterId, 'x')] };
      h.script(again, again, again, { text: 'It hits.' });
      await h.lever(campaignId, 'flag', { objection: 'No.' }, player);
      expect(await hp(characterId)).toBe(15);
    });

    it('Retry never applies a change twice, however often the AI asks and whatever else it did', async () => {
      const { campaignId, characterId } = await table('Five times');
      h.script({ text: '', toolCalls: [trap(characterId)] }, OUTAGE);
      await h.sendMessage(campaignId, { input: 'I open the chest.' });
      h.resetMock();
      const again = { text: '', toolCalls: [trap(characterId, 'x')] };
      h.script(act('other', 'update_character_hp', { characterId, delta: -1 }), again, again, again, {
        text: '',
        toolCalls: [trap(characterId, 'y'), trap(characterId, 'z')],
      }, { text: 'The dart hits.' });
      expect((await h.lever(campaignId, 'nudge', {}, player)).body.stopReason).toBe('complete');
      expect(await hp(characterId)).toBe(14);
    });

    it('allows two equal changes in one turn, and a Retry repeats neither', async () => {
      const { campaignId, characterId } = await table('Two darts');
      h.script({ text: '', toolCalls: [trap(characterId, 'a'), trap(characterId, 'b')] }, OUTAGE);
      await h.sendMessage(campaignId, { input: 'I open the chest.' });
      expect(await hp(characterId)).toBe(10);
      h.script({ text: '', toolCalls: [trap(characterId, 'c'), trap(characterId, 'd'), trap(characterId, 'e')] }, { text: 'Two darts.' });
      await h.lever(campaignId, 'nudge', {}, player);
      expect(await hp(characterId)).toBe(10);
    });

    it('a preview is not a step: Retry gets a new one it can apply, and applies it only once', async () => {
      const { campaignId } = await table('Preview');
      const { encounterId, targetId, strike } = await fight(campaignId);
      const preview = act('look', 'resolve_action', { ...strike, commit: false });
      const pendingChain = (): string =>
        (db().get(sql`SELECT id FROM action_pending_resolutions ORDER BY rowid DESC LIMIT 1`) as { id: string }).id;
      /** The model reads the chain id from the preview, so script the apply once it exists. */
      const applyLatest = (nth: number): void =>
        onCall(nth, async () => {
          h.script(act('apply', 'apply_action', { encounterId, chainId: pendingChain() }), OUTAGE);
        });

      h.script(preview, OUTAGE);
      await h.sendMessage(campaignId, { input: 'I strike.' });
      expect(await combatantHp(encounterId, targetId)).toBe(10);

      h.resetMock();
      h.script(preview);
      applyLatest(2);
      await h.lever(campaignId, 'nudge', {}, player);
      expect(sent(0)).not.toContain('resolve_action: done');
      expect(sent(1)).toContain('chainId');
      expect(sent(1)).not.toContain('not_repeated');
      const hurt = await combatantHp(encounterId, targetId);
      expect(hurt).toBeLessThan(10);

      // Preview and apply is the same step as committing at once, so neither way repeats it.
      jest.restoreAllMocks();
      h.resetMock();
      h.script(preview);
      applyLatest(2);
      await h.lever(campaignId, 'nudge', {}, player);
      expect(sent(2)).toContain('not_repeated');
      h.resetMock();
      h.script(act('direct', 'resolve_action', strike), { text: 'The strike lands.' });
      await h.lever(campaignId, 'nudge', {}, player);
      expect(await combatantHp(encounterId, targetId)).toBe(hurt);
    });
  });

  it('an earlier roll does not back up a claim that something was approved, an earlier change does', async () => {
    const claim = { text: 'The DM has approved this, so it stands.' };
    for (const goOn of [
      (id: number) => h.lever(id, 'flag', { objection: 'Really?' }, player),
      (id: number) => h.sendMessage(id, { input: 'Go on.' }, player),
    ]) {
      const { campaignId, characterId } = await table('Claims');
      h.resetMock();
      h.script({ text: '', toolCalls: [call('roll', 'roll_dice', { campaignId, expr: '1d20' })] }, OUTAGE, claim);
      await h.sendMessage(campaignId, { input: 'I climb.' });
      expect((await goOn(campaignId)).body.grounding.unsupportedCount).toBe(1);

      h.script({ text: '', toolCalls: [trap(characterId)] }, OUTAGE, claim);
      await h.sendMessage(campaignId, { input: 'I open the chest.' });
      expect((await goOn(campaignId)).body.grounding.unsupportedCount).toBe(0);
    }
  });

  it('ends the turn, with the message box open, at the second step with a forbidden action', async () => {
    const { campaignId } = await table('Forbidden');
    const roll = call('roll', 'roll_dice', { campaignId, expr: '1d20' });
    const rename = call('rename', 'update_campaign', { campaignId, name: 'Hijacked' });
    h.script(...Array.from({ length: 6 }, () => ({ text: '', toolCalls: [roll, rename] })));
    const res = await h.sendMessage(campaignId, { input: 'I search the room.' }, player);
    expect(res.body).toMatchObject({ stopReason: 'tool_error', steps: 2 });
    expect((await h.getDriverSession(campaignId)).body).toMatchObject({ state: 'awaiting_players', status: 'idle' });

    // Four in one step and one in the next is not five in one step.
    h.resetMock();
    h.script({ text: '', toolCalls: [rename, rename, rename, rename] }, { text: '', toolCalls: [rename] });
    expect((await h.sendMessage(campaignId, { input: 'Again.' }, player)).body.stopReason).toBe('tool_error');
    h.resetMock();
    h.script({ text: 'You find a loose stone.' });
    expect((await h.sendMessage(campaignId, { input: 'I look again.' }, player)).body.stopReason).toBe('complete');
  });

  it('uses the reply limit set on the provider that answers, unless the message has its own', async () => {
    const { campaignId } = await table('Provider limit');
    const config = (path: string, maxTokens?: number) =>
      request(h.server)
        .put(`/api/v1/${path}`)
        .set(dm)
        .send({ providerType: 'mock', model: 'mock-1', apiKey: 'sk-test-key-1234', params: maxTokens ? { maxTokens } : {} });
    // The real configuration, answered by the scripted provider.
    const real = new ConfigAiProviderResolver(h.ctx.app.get(AiProviderConfigService));
    const resolver = h.ctx.app.get<AiProviderResolver>(AI_PROVIDER_RESOLVER);
    const scripted = <T extends object>(found: T | null) => found && { ...found, provider: h.mock };
    resolver.resolveForExecution = async (id) => scripted(await real.resolveForExecution(id));
    resolver.resolveFallbackForExecution = async (id) => scripted(await real.resolveFallbackForExecution(id));
    try {
      const own = `campaigns/${campaignId}/ai-provider`;
      const caps = async (body: { maxTokens?: number } = {}, headers = dm, answers: Array<{ text: string }> = [{ text: 'Yes.' }]) => {
        h.resetMock();
        h.script(...answers);
        await h.sendMessage(campaignId, { input: 'Hello?', ...body }, headers);
        return h.mock.received.map((r) => r.maxTokens);
      };
      expect((await config(own, 600)).status).toBe(200);
      expect(await caps()).toEqual([600]);
      expect(await caps({ maxTokens: 300 }, player)).toEqual([300]);
      expect(await caps({ maxTokens: 2000 })).toEqual([2000]);
      expect(await caps({ maxTokens: 2000 }, player)).toEqual([600]);
      expect((await config(own, 6000)).status).toBe(200);
      expect(await caps()).toEqual([6000]);

      // The backup provider keeps its own limit.
      const down = { text: '', throwError: new AiProviderError('transport', 'mock: reset', { provider: 'mock' }) };
      await config(`${own}/fallback`, 700);
      const failover = await caps({}, dm, [down, down, { text: 'Backup.' }]);
      expect(failover[0]).toBe(6000);
      expect(failover.at(-1)).toBe(700);

      // No provider of its own: the server's applies, with the limit set there.
      expect((await config('settings/ai-provider', 500)).status).toBe(200);
      expect((await request(h.server).delete(`/api/v1/${own}`).set(dm)).status).toBeLessThan(300);
      expect(await caps()).toEqual([500]);
    } finally {
      delete resolver.resolveForExecution;
      delete resolver.resolveFallbackForExecution;
    }
  });

  it('gives a step 4,096 tokens by default, keeps a chosen limit, and never exceeds the budget', async () => {
    const { campaignId } = await table('Reply limit');
    h.script({ text: 'One.' }, { text: 'Two.' }, { text: 'Three.' });
    await h.sendMessage(campaignId, { input: 'a' });
    await h.sendMessage(campaignId, { input: 'b', maxTokens: 300 });
    const { tokensUsed } = (await h.getSeat(campaignId)).body;
    await h.configureSeat(campaignId, { ...seat, tokenBudget: tokensUsed + 2_000 });
    await h.sendMessage(campaignId, { input: 'c' });
    const caps = h.mock.received.map((r) => r.maxTokens as number);
    expect(caps.slice(0, 2)).toEqual([4096, 300]);
    expect(caps[2]).toBeLessThanOrEqual(2_000);
  });

  describe('a turn that the server started itself (#2493)', () => {
    const PROMPT = 'The encounter has just ended.';
    /** The messages of the nth request that hold the server's prompt, and what the story says a player wrote. */
    const prompts = (n: number): string[] =>
      h.mock.received[n].messages.flatMap((m) => (m.role === 'user' && m.content?.includes(PROMPT) ? [m.content] : []));
    const playerLines = async (campaignId: number): Promise<unknown[]> =>
      (await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/transcript`).set(player)).body.items
        .filter((e: { kind: string }) => e.kind === 'player.action')
        .map((e: { payload: { text: string } }) => e.payload.text);

    it('is repeated by Retry as the same request, not as something a player wrote', async () => {
      const { campaignId } = await table('Server turn');
      h.script(OUTAGE, OUTAGE, { text: 'The dust settles.' });
      expect((await post(campaignId, 'ai-dm/trigger', { type: 'encounterEnded' })).status).toBe(202);
      expect((await h.lever(campaignId, 'nudge', {}, player)).status).toBe(201);
      restart(campaignId);
      expect((await h.lever(campaignId, 'nudge', { hint: 'Look at the banner.' }, player)).body.narration).toBe('The dust settles.');

      expect(prompts(0)).toHaveLength(1);
      expect(prompts(0)[0]).not.toContain('PLAYER_MESSAGE');
      expect(prompts(1)).toEqual(prompts(0));
      expect(prompts(2)).toEqual(prompts(0));
      // The hint is still a player's.
      expect(sent(2)).toMatch(/PLAYER_MESSAGE_START\][^[]*Look at the banner\./);
      expect(await playerLines(campaignId)).toEqual([]);
    });

    it('is not put into the mouth of a player who disputes it, nor is the dispute taken for the server', async () => {
      const { campaignId } = await table('Server turn disputed');
      h.script({ text: 'The bandits lie dead.' }, OUTAGE, { text: 'You are right, one fled.' }, OUTAGE, { text: 'It opens.' });
      await post(campaignId, 'ai-dm/trigger', { type: 'encounterEnded' });
      await h.lever(campaignId, 'flag', { objection: 'One of them fled.' }, player);
      expect(prompts(1)).toEqual([]);
      await h.lever(campaignId, 'nudge', {}, player);
      for (const n of [1, 2]) expect(sent(n)).toMatch(/PLAYER_MESSAGE_START\][^]*DISPUTES[^]*One of them fled[^]*PLAYER_MESSAGE_END/);

      await h.sendMessage(campaignId, { input: 'I open the gate.' }, player);
      expect((await h.lever(campaignId, 'nudge', {}, player)).body.narration).toBe('It opens.');
      for (const n of [3, 4]) expect(sent(n)).toMatch(/PLAYER_MESSAGE_START\][^[]*I open the gate\./);
    });
  });
});
