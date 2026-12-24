import request from 'supertest';
import { sql } from 'drizzle-orm';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { AiDmStreamService } from '../src/modules/ai-driver/ai-driver-stream.service';
import { MAX_PENDING_TOOL_CONFIRMATIONS } from '../src/modules/ai-driver/driver-tool-policy';

/**
 * #2275 — in co-DM mode an action is rolled before it waits. The DM reads the real result, and
 * approving applies exactly that.
 */
describe('ai-dm driver — co-DM mode rolls first (#2275)', () => {
  let h: AiEvalHarness;

  beforeAll(async () => {
    h = await createAiEvalHarness({ model: 'roll-first-model' });
    await h.enableExperimental();
    await h.ctx.app.listen(0, '127.0.0.1');
  });
  beforeEach(() => h.resetMock());
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => h.close());

  type Waiting = { id: string; tool: string; args: Record<string, unknown>; summary?: string };
  type Creature = { id: number; name: string; hpCurrent: number; conditions: string[]; characterId: number | null };

  const db = () => h.ctx.app.get<DrizzleDb>(DB);
  const api = (method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object, headers = dm) => {
    const req = request(h.server)[method](`/api/v1/${path}`).set(headers);
    return body ? req.send(body) : req;
  };
  const made = async (path: string, body: object = {}) => {
    const res = await api('post', path, body);
    if (res.status >= 300) throw new Error(`${path}: ${res.status} ${res.text}`);
    return res.body;
  };
  /** Rolls that are stored and not applied yet. */
  const stored = (encounterId: number): number =>
    db().all(sql`select id from action_pending_resolutions where encounter_id = ${encounterId}`).length;
  /** What the AI read after its nth reply. */
  const told = (n = -1): string => JSON.stringify(h.mock.received.at(n)?.messages.at(-1)).replace(/\\+"/g, '"');

  /** 10 to 100 damage, so that a second roll would hardly ever give the same number. */
  const hit = { damage: [{ formula: '10d10', type: 'fire' }], effects: [{ condition: 'poisoned' }] };
  const attack = { mode: 'attack', attack: { bonus: '+50' }, targets: { count: 1, allow: 'any' }, outcomes: { hit, crit: hit } };

  /** Mira's turn in a running fight against a goblin and a creature the players do not know. */
  async function fight(name: string) {
    const campaignId = await h.createCampaign(name);
    await h.configureSeat(campaignId, { mode: 'driver', tokenBudget: 10_000_000 });
    const mira = await made(`campaigns/${campaignId}/characters`, {
      name: 'Mira', ac: 15, hpCurrent: 900, hpMax: 900, stats: { DEX: 10 }, ownerUserId: 'ai-eval-player',
    });
    const lich = await made(`campaigns/${campaignId}/npcs`, { name: 'Vashra the Lich', hidden: true });
    const { id: encounterId } = await made(`campaigns/${campaignId}/encounters`, { name: 'Ambush', hidden: false });
    const enemy = { hpMax: 900, statblock: { ac: 14, dex: 10 } };
    await made(`encounters/${encounterId}/combatants`, { kind: 'monster', name: 'Goblin', ...enemy });
    await made(`encounters/${encounterId}/combatants`, { kind: 'npc', npcId: lich.id, ...enemy });
    const creatures = async (): Promise<Creature[]> => (await api('get', `encounters/${encounterId}`)).body.combatants;
    const id: Record<string, number> = {};
    for (const [i, c] of (await creatures()).entries()) {
      id[c.name] = c.id;
      await api('patch', `encounters/${encounterId}/combatants/${c.id}`, { initiative: c.characterId === mira.id ? 30 : 20 - i });
    }
    await made(`encounters/${encounterId}/start`);
    expect((await api('post', `campaigns/${campaignId}/ai-dm/collaborative`, { enabled: true })).status).toBe(200);

    const waiting = async (): Promise<Waiting[]> => (await api('get', `campaigns/${campaignId}/ai-dm/tool-confirmations`)).body;
    const act = (actor: string, targets: string[], more: object = {}) => ({
      encounterId, actorCombatantId: id[actor], actionName: 'Fire Bolt', spec: attack, targetIds: targets.map((t) => id[t]), commit: true, ...more,
    });
    let n = 0;
    /** The AI makes these calls, one after another, for one message. */
    const ai = async (...calls: Array<[string, object]>) => {
      h.script(
        ...calls.map(([tool, args]) => ({ text: '', toolCalls: [{ id: 'call_0', name: tool, arguments: args as Record<string, unknown> }] })),
        { text: `The air crackles (${++n}).` },
      );
      const res = await h.sendMessage(campaignId, { input: `go ${n}` }, player);
      expect(res.status).toBe(201);
      return res.body.toolCalls as Array<{ name: string; isError: boolean; pendingConfirmation?: boolean }>;
    };
    return {
      campaignId,
      encounterId,
      id,
      waiting,
      act,
      ai,
      answer: (confirmationId: string, action = 'approve') =>
        api('post', `campaigns/${campaignId}/ai-dm/tool-confirmation`, { action, confirmationId }),
      creature: async (who: string) => (await creatures()).find((c) => c.id === id[who])!,
    };
  }
  const damageIn = (summary = ''): number => Number(/(\d+) damage/.exec(summary)?.[1]);

  it('the DM reads who hits whom for how much, and approving applies exactly that', async () => {
    const f = await fight('Real result');
    // Two characters who are not in the fight, with the same id numbers as the two creatures.
    for (let id = 0; id < Math.max(f.id.Goblin, f.id.Mira); ) {
      id = (await made(`campaigns/${f.campaignId}/characters`, { name: 'Bystander', hpCurrent: 5, hpMax: 5 })).id;
    }
    const namesake = await api('get', `characters/${f.id.Goblin}`);
    expect(namesake.body.name).not.toBe('Goblin');

    expect(await f.ai(['resolve_action', f.act('Goblin', ['Mira'], { rollMode: 'crit' })])).toMatchObject([{ pendingConfirmation: true }]);
    const [entry] = await f.waiting();
    expect(entry.summary).toMatch(/^Goblin · Fire Bolt — Mira: attack \d+ \(d20 \d+ \+50.*\) vs AC 15 → crit; \d+ damage, poisoned$/);
    expect(await f.creature('Mira')).toMatchObject({ hpCurrent: 900, conditions: [] });
    // The AI knows the result, and that it still waits.
    expect(told()).toContain(entry.summary);
    expect(told()).toContain('has NOT happened yet');

    const res = await f.answer(entry.id);
    expect(res.body.result).toMatchObject({ isError: false });
    expect(await f.creature('Mira')).toMatchObject({ hpCurrent: 900 - damageIn(entry.summary), conditions: ['poisoned'] });
    expect(stored(f.encounterId)).toBe(0);
    // It can be taken back like any other action.
    expect((await api('post', `campaigns/${f.campaignId}/ai-dm/undo`)).status).toBe(201);
    expect(await f.creature('Mira')).toMatchObject({ hpCurrent: 900, conditions: [] });
    expect(await f.waiting()).toHaveLength(0);
  });

  it('players learn nothing of the result before it is approved', async () => {
    const f = await fight('Players');
    const frames: unknown[] = [];
    const stream = h.ctx.app.get(AiDmStreamService);
    const emit = stream.emit.bind(stream);
    jest.spyOn(stream, 'emit').mockImplementation((event) => {
      frames.push(event);
      emit(event);
    });
    const save = {
      mode: 'save', save: { ability: 'DEX', dc: { kind: 'fixed', dc: 60 } }, targets: { count: 3, allow: 'any' },
      outcomes: { failure: { damage: [{ formula: '10d10', flat: 100, type: 'cold' }], effects: [{ condition: 'frozen', ongoingDamage: 7 }] } },
    };
    const all = f.act('Vashra the Lich', ['Mira', 'Goblin'], { actionName: 'Ice Storm', spec: save });
    h.script(
      { text: '', toolCalls: [{ id: 'a', name: 'resolve_action', arguments: { ...all, commit: false } }] },
      { text: '', toolCalls: [{ id: 'b', name: 'resolve_action', arguments: all }] },
      { text: 'Frost creeps over the stones.' },
    );
    const reply = await h.sendMessage(f.campaignId, { input: 'I wait.' }, player);
    const [entry] = await f.waiting();
    const amounts = [...(entry.summary ?? '').matchAll(/(\d{3}) damage/g)].map((m) => m[1]);
    expect(entry.summary).toMatch(/Mira: .*Goblin: .*Mira: 7 ongoing damage; Goblin: 7 ongoing damage$/);
    expect(amounts).toHaveLength(2);

    const seen = [JSON.stringify(frames), JSON.stringify(reply.body)];
    for (const path of [
      `campaigns/${f.campaignId}/ai-dm/session`, `campaigns/${f.campaignId}/ai-dm/transcript`, `campaigns/${f.campaignId}/rolls`,
      `campaigns/${f.campaignId}/notifications`, `encounters/${f.encounterId}`, `encounters/${f.encounterId}/events`,
    ]) {
      seen.push((await api('get', path, undefined, player)).text);
    }
    for (const text of seen) {
      expect(text).not.toMatch(/Vashra|Ice Storm|frozen/);
      for (const amount of amounts) expect(text).not.toMatch(new RegExp(`\\b(${amount}|${900 - Number(amount)})\\b`));
    }
    expect((await api('get', `campaigns/${f.campaignId}/ai-dm/tool-confirmations`, undefined, player)).status).toBe(403);
    expect((await f.answer(entry.id)).body.result).toMatchObject({ isError: false });
    expect((await f.creature('Mira')).hpCurrent).toBe(900 - Number(amounts[0]));
    expect((await f.creature('Goblin')).hpCurrent).toBe(900 - Number(amounts[1]));
  });

  it('lets the AI look at a result first, and then only that one waits', async () => {
    const f = await fight('Look first');
    expect(await f.ai(['resolve_action', f.act('Goblin', ['Mira'], { commit: false })])).toEqual([
      expect.not.objectContaining({ pendingConfirmation: true }),
    ]);
    expect(await f.waiting()).toHaveLength(0);
    const { chainId } = db().get(sql`select id as chainId from action_pending_resolutions where encounter_id = ${f.encounterId}`) as { chainId: string };
    expect(told()).toContain(chainId);

    expect(await f.ai(['apply_action', { encounterId: f.encounterId, chainId }])).toMatchObject([{ pendingConfirmation: true }]);
    expect(stored(f.encounterId)).toBe(1);
    const [entry] = await f.waiting();
    expect(entry.summary).toContain('Goblin · Fire Bolt — Mira');
    // Half an hour later, after other rolls have cleaned up old previews, it is still there.
    db().run(sql`update action_pending_resolutions set created_at = '2026-01-01T00:00:00.000Z' where id = ${chainId}`);
    await made(`encounters/${f.encounterId}/actions/resolve`, f.act('Goblin', ['Mira'], { commit: false, encounterId: undefined }));
    expect((await f.answer(entry.id)).body.result).toMatchObject({ isError: false });
    expect((await f.creature('Mira')).hpCurrent).toBe(900 - damageIn(entry.summary));
  });

  it('gives a result that is gone, or from an earlier turn, back to the AI instead of asking the DM', async () => {
    const f = await fight('Old results');
    expect(await f.ai(['apply_action', { encounterId: f.encounterId, chainId: 'chain-expired' }])).toMatchObject([{ isError: true }]);
    expect(told()).toContain('not_queued');
    const { chainId } = await made(`encounters/${f.encounterId}/actions/resolve`, { ...f.act('Goblin', ['Mira'], { commit: false }), encounterId: undefined });
    await made(`encounters/${f.encounterId}/next-turn`);
    expect(await f.ai(['apply_action', { encounterId: f.encounterId, chainId }])).toMatchObject([{ isError: true }]);
    expect(told()).toContain('rolled on an earlier turn');
    expect(await f.waiting()).toHaveLength(0);
  });

  it('two hits on the same target both land, also when hit points changed in between', async () => {
    const f = await fight('Two hits');
    // Both belong to one action, as with Multiattack.
    const free = f.act('Goblin', ['Mira'], { spec: { ...attack, cost: { slot: '' } } });
    await f.ai(['resolve_action', free], ['resolve_action', free]);
    const queue = await f.waiting();
    expect(queue).toHaveLength(2);
    expect((await f.answer(queue[1].id)).body.result).toMatchObject({ isError: false });
    await api('patch', `encounters/${f.encounterId}/combatants/${f.id.Mira}`, { hpSet: 500 });
    expect((await f.answer(queue[0].id)).body.result).toMatchObject({ isError: false });
    expect((await f.creature('Mira')).hpCurrent).toBe(500 - damageIn(queue[0].summary));
  });

  it('tells the DM when the turn has changed, keeps the entry, and applies it once the turn is back', async () => {
    const f = await fight('Turn changed');
    await f.ai(['resolve_action', f.act('Mira', ['Goblin'])]);
    const [entry] = await f.waiting();
    await made(`encounters/${f.encounterId}/next-turn`);
    const refused = await f.answer(entry.id);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain('the turn has changed');
    expect((await f.creature('Goblin')).hpCurrent).toBe(900);
    expect(await f.waiting()).toEqual([entry]);
    expect((await h.getAudit(f.campaignId)).body.map((e: { action: string }) => e.action)).toContain('ai-dm.driver.confirmation.not_applied');

    await made(`encounters/${f.encounterId}/undo-turn`);
    expect((await f.answer(entry.id)).body.result).toMatchObject({ isError: false });
    expect((await f.creature('Goblin')).hpCurrent).toBe(900 - damageIn(entry.summary));
  });

  it('a whole turn can be approved in order, with the next creature already rolled', async () => {
    const f = await fight('In order');
    await f.ai(
      ['resolve_action', f.act('Mira', ['Goblin'])],
      ['next_turn', { encounterId: f.encounterId }],
      ['resolve_action', f.act('Goblin', ['Mira'])],
    );
    for (const { id } of await f.waiting()) expect((await f.answer(id)).body.result).toMatchObject({ isError: false });
    expect((await f.creature('Goblin')).hpCurrent).toBeLessThan(900);
    expect((await f.creature('Mira')).hpCurrent).toBeLessThan(900);
  });

  it.each([
    ['its armor class changed', 'armor class of Goblin is now 19', (f: Awaited<ReturnType<typeof fight>>) =>
      api('patch', `encounters/${f.encounterId}/combatants/${f.id.Goblin}`, { statblock: { ac: 19, dex: 10 } })],
    ['the target left', 'Goblin is no longer in this fight', (f: Awaited<ReturnType<typeof fight>>) =>
      api('delete', `encounters/${f.encounterId}/combatants/${f.id.Goblin}`)],
    ['the fight ended', 'the fight has ended', (f: Awaited<ReturnType<typeof fight>>) => api('post', `encounters/${f.encounterId}/end`)],
  ])('tells the DM when %s, and a rejection clears it', async (_what, reason, change) => {
    const f = await fight(reason);
    await f.ai(['resolve_action', f.act('Mira', ['Goblin'])]);
    const [entry] = await f.waiting();
    expect((await change(f)).status).toBeLessThan(300);
    const refused = await f.answer(entry.id);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain(reason);
    expect((await f.answer(entry.id, 'reject')).status).toBe(201);
    expect(await f.waiting()).toHaveLength(0);
  });

  it('counts what already waits: the AI hears that no action is left, the DM is not asked in vain', async () => {
    const f = await fight('No action left');
    // For the creature whose turn it is, and for the next one that was rolled ahead.
    for (const [actor, target] of [['Mira', 'Goblin'], ['Goblin', 'Mira']]) {
      const swing: [string, object] = ['resolve_action', f.act(actor, [target])];
      expect(await f.ai(swing, swing)).toMatchObject([{ pendingConfirmation: true }, { isError: true }]);
      expect(told(-1)).toContain('no such action left');
      const [entry] = await f.waiting();
      expect((await f.answer(entry.id)).body.result).toMatchObject({ isError: false });
      expect(await f.waiting()).toHaveLength(0);
    }
    expect(await f.ai(['resolve_action', f.act('Mira', ['Goblin'])])).toMatchObject([{ isError: true }]);
  });

  it('tells the DM when the action has been used up meanwhile, and keeps the entry', async () => {
    const f = await fight('Used up');
    await f.ai(['resolve_action', f.act('Mira', ['Goblin'])]);
    const queue = await f.waiting();
    await made(`encounters/${f.encounterId}/actions/resolve`, { ...f.act('Mira', ['Goblin']), encounterId: undefined });
    const { hpCurrent } = await f.creature('Goblin');
    const refused = await f.answer(queue[0].id);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain('only 0 of 1 remain this turn');
    expect(await f.waiting()).toEqual(queue);
    expect((await f.creature('Goblin')).hpCurrent).toBe(hpCurrent);
  });

  it('Retry never rolls again for an action that waits, was approved or was rejected', async () => {
    const f = await fight('Retry');
    const swing: [string, object] = ['resolve_action', f.act('Goblin', ['Mira'])];
    await f.ai(swing);
    const [entry] = await f.waiting();
    const retry = async () => {
      h.script({ text: '', toolCalls: [{ id: 'again', name: swing[0], arguments: swing[1] as Record<string, unknown> }] }, { text: `Still tense ${Math.random()}.` });
      expect((await h.lever(f.campaignId, 'nudge', {}, player)).status).toBe(201);
      expect(told()).toContain('not_repeated');
      expect(told()).toContain(`${damageIn(entry.summary)} damage`);
    };
    await retry();
    expect(await f.waiting()).toEqual([entry]);
    expect(stored(f.encounterId)).toBe(1);
    await f.answer(entry.id);
    await retry();
    expect(await f.waiting()).toHaveLength(0);

    await f.ai(swing);
    await f.answer((await f.waiting())[0].id, 'reject');
    h.script({ text: '', toolCalls: [{ id: 'again', name: swing[0], arguments: swing[1] as Record<string, unknown> }] }, { text: 'It holds back.' });
    await h.lever(f.campaignId, 'nudge', {}, player);
    expect(told()).toContain('turned down by the DM');
    expect(await f.waiting()).toHaveLength(0);
  });

  it('does not roll when the list is full or the action cannot be worked out', async () => {
    const f = await fight('No roll');
    expect(await f.ai(['resolve_action', f.act('Goblin', [])])).toMatchObject([{ isError: true }]);
    expect(told()).toContain('needs at least one target');
    const next: [string, object] = ['next_turn', { encounterId: f.encounterId }];
    for (let i = 0; i < MAX_PENDING_TOOL_CONFIRMATIONS / 5; i++) await f.ai(next, next, next, next, next);
    expect(await f.waiting()).toHaveLength(MAX_PENDING_TOOL_CONFIRMATIONS);
    expect(await f.ai(['resolve_action', f.act('Goblin', ['Mira'])])).toMatchObject([{ isError: true }]);
    expect(told()).toContain('approval_queue_full');
    expect(stored(f.encounterId)).toBe(0);
  });
});
