import request from 'supertest';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';
import { AiDriverService } from '../src/modules/ai-driver/ai-driver.service';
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

  const seat = { mode: 'driver' as const, tokenBudget: 1_000_000 };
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
  /** What the model was sent on its nth call since the last reset. */
  const sent = (n: number): string => JSON.stringify(h.mock.received[n].messages);
  /** Drop everything held in memory, as a restart does. */
  function restart(campaignId: number): void {
    const driver = h.ctx.app.get(AiDriverService) as unknown as Record<string, Map<number, unknown> | undefined>;
    for (const key of ['sessions', 'lastInputs', 'turnJournals']) driver[key]?.delete(campaignId);
  }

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
    expect(sent(0)).toContain('Your previous turn stopped early');
    expect(sent(0)).toContain('update_character_hp: done');
    await h.sendMessage(campaignId, { input: 'I look inside.' }, player);
    expect(sent(1)).not.toContain('Your previous turn stopped early');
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
    const { DB } = await import('../src/db/db.module');
    const { sql } = await import('drizzle-orm');
    (h.ctx.app.get(DB) as { run(q: unknown): void }).run(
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
      const { encounterId } = await fight(campaignId);
      const end = call('end', 'end_encounter', { encounterId });
      h.script(BAD, BAD, { text: '', toolCalls: [end] }, BAD, BAD, { text: '' });
      const first = await h.sendMessage(campaignId, { input: 'We flee.' });
      expect(first.body.stopReason).toBe('complete');

      const pending = async (): Promise<Array<{ id: string }>> =>
        (await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmations`).set(dm)).body;
      h.resetMock();
      h.script({ text: '', toolCalls: [{ ...end, id: 'end-again' }] }, { text: '' });
      await h.lever(campaignId, 'nudge', {}, player);
      expect(sent(0)).toContain('waiting for the DM to approve it');
      expect(await pending()).toHaveLength(1);

      const [{ id }] = await pending();
      await request(h.server)
        .post(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmation`)
        .set(dm)
        .send({ action: 'reject', confirmationId: id });
      h.resetMock();
      h.script({ text: '', toolCalls: [{ ...end, id: 'end-third' }] }, { text: 'The fight goes on.' });
      await h.lever(campaignId, 'nudge', {}, player);
      expect(sent(0)).toContain('turned down by the DM');
      expect(await pending()).toHaveLength(0);
    });

    it('does not repeat a change the DM approved after the turn ended', async () => {
      const { campaignId } = await table('Approved later');
      await fight(campaignId);
      const grant = call('gold', 'adjust_treasury', { campaignId, delta: { gp: 10 } });
      h.script({ text: '', toolCalls: [grant] }, { text: '' });
      await h.sendMessage(campaignId, { input: 'We loot the room.' });
      const waiting = await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmations`).set(dm);
      const ok = await request(h.server)
        .post(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmation`)
        .set(dm)
        .send({ action: 'approve', confirmationId: waiting.body[0].id });
      expect(ok.body.result.isError).toBe(false);

      restart(campaignId);
      h.resetMock();
      h.script({ text: '', toolCalls: [{ ...grant, id: 'gold2' }] }, { text: 'You pocket 10 gold.' });
      await h.lever(campaignId, 'nudge', {}, player);
      expect(sent(0)).toContain('adjust_treasury: done');
      const after = await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmations`).set(dm);
      expect(after.body).toHaveLength(0);
    });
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
});
