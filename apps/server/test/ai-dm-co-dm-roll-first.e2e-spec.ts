import crypto from 'node:crypto';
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
  beforeEach(() => {
    h.resetMock();
    // No luck in this file: every d20 shows 11, so all attacks here hit without a critical, and
    // each roll of ten other dice in a row adds up to a different number than the one before.
    let rolled = 0;
    (jest.spyOn(crypto, 'randomInt') as unknown as jest.Mock).mockImplementation((_min: number, max: number) =>
      max === 21 ? 11 : 1 + (rolled++ % Math.min(9, max - 1)),
    );
  });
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

  const hit = { damage: [{ formula: '10d10', type: 'fire' }], effects: [{ condition: 'poisoned' }] };
  const attack = { mode: 'attack', attack: { bonus: '+50' }, targets: { count: 1, allow: 'any' }, outcomes: { hit, crit: hit } };

  /** Mira's turn in a running fight against a goblin and a creature the players do not know. */
  async function fight(name: string) {
    const campaignId = await h.createCampaign(name);
    await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false, tokenBudget: 10_000_000 });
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
    /** The AI makes these calls, one after another, for one message. A DM sends it, and reads at once what became of them. */
    const ai = async (...calls: Array<[string, object]>) => {
      h.script(
        ...calls.map(([tool, args]) => ({ text: '', toolCalls: [{ id: 'call_0', name: tool, arguments: args as Record<string, unknown> }] })),
        { text: `The air crackles (${++n}).` },
      );
      const res = await h.sendMessage(campaignId, { input: `go ${n}`, maxSteps: Math.max(6, calls.length + 1) });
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
  type Fight = Awaited<ReturnType<typeof fight>>;
  const damageIn = (summary = ''): number => Number(/(\d+) damage/.exec(summary)?.[1]);
  const pass = async (f: Fight, turns = 1) => {
    for (let i = 0; i < turns; i++) await made(`encounters/${f.encounterId}/next-turn`);
  };
  const approved = async (f: Fight, entry: Waiting) => expect((await f.answer(entry.id)).body.result).toMatchObject({ isError: false });
  const refused = async (f: Fight, entry: Waiting, reason: string) => {
    const res = await f.answer(entry.id);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain(reason);
    expect(await f.waiting()).toContainEqual(entry);
  };
  /** The call that takes back the action applied last. */
  const undoLast = (f: Fight, actor: string): [string, object] => {
    const { id } = db().get(sql`select id from action_apply_chains where encounter_id = ${f.encounterId} order by rowid desc limit 1`) as { id: string };
    return ['undo_action', { encounterId: f.encounterId, actorCombatantId: f.id[actor], chainId: id }];
  };
  const PENDING = { pendingConfirmation: true };
  const REFUSED = { isError: true };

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
    jest.spyOn(stream, 'emit').mockImplementation((...args) => {
      frames.push(args[0]);
      emit(...args);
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

  it('a preview that fails holds no text back, and one that works is applied with it (#2452)', async () => {
    const f = await fight('Failed preview');
    const { chainId } = await made(`encounters/${f.encounterId}/actions/resolve`, { ...f.act('Mira', ['Goblin'], { commit: false }), encounterId: undefined });
    const calls = (name: string, args: object) => [{ id: 'call_0', name, arguments: args as Record<string, unknown> }];
    h.script(
      { text: 'Mira hurls fire at the goblin.', toolCalls: calls('resolve_action', f.act('Mira', [], { commit: false })) },
      { text: '', toolCalls: calls('apply_action', { encounterId: f.encounterId, chainId }) },
      { text: 'Your move.' },
    );
    const res = await h.sendMessage(f.campaignId, { input: 'go' });
    expect(res.body.toolCalls).toMatchObject([REFUSED, PENDING]);
    const read = async () => JSON.stringify((await api('get', `campaigns/${f.campaignId}/ai-dm/transcript?limit=200`, undefined, player)).body);
    expect(await read()).not.toMatch(/hurls fire|Your move/);
    await approved(f, (await f.waiting())[0]);
    expect(await read()).toContain('Mira hurls fire at the goblin.');
    expect(await read()).toContain('Your move.');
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
    await refused(f, entry, 'the turn has changed');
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
    ['its armor class changed', 'armor class of Goblin is now 19', (f: Fight) =>
      api('patch', `encounters/${f.encounterId}/combatants/${f.id.Goblin}`, { statblock: { ac: 19, dex: 10 } })],
    ['the target left', 'Goblin is no longer in this fight', (f: Fight) =>
      api('delete', `encounters/${f.encounterId}/combatants/${f.id.Goblin}`)],
    ['the fight ended', 'the fight has ended', (f: Fight) => api('post', `encounters/${f.encounterId}/end`)],
  ])('tells the DM when %s, and a rejection clears it', async (_what, reason, change) => {
    const f = await fight(reason);
    await f.ai(['resolve_action', f.act('Mira', ['Goblin'])]);
    expect((await change(f)).status).toBeLessThan(300);
    const [entry] = await f.waiting();
    await refused(f, entry, reason);
    expect((await f.answer(entry.id, 'reject')).status).toBe(201);
    expect(await f.waiting()).toHaveLength(0);
  });

  it('counts what already waits: the AI hears that no action is left, the DM is not asked in vain', async () => {
    const f = await fight('No action left');
    // For the creature whose turn it is, and for the next one that was rolled ahead.
    for (const [actor, target] of [['Mira', 'Goblin'], ['Goblin', 'Mira']]) {
      const swing: [string, object] = ['resolve_action', f.act(actor, [target])];
      expect(await f.ai(swing, swing)).toMatchObject([{ pendingConfirmation: true }, { isError: true }]);
      expect(told()).toContain('only 0 of 1 remain this turn');
      const [entry] = await f.waiting();
      expect((await f.answer(entry.id)).body.result).toMatchObject({ isError: false });
      expect(await f.waiting()).toHaveLength(0);
    }
    expect(await f.ai(['resolve_action', f.act('Mira', ['Goblin'])])).toMatchObject([{ isError: true }]);
  });

  it('an attack can be taken back and rolled again in one reply, and both wait', async () => {
    const f = await fight('Undo and redo');
    const swing: [string, object] = ['resolve_action', f.act('Mira', ['Goblin'])];
    await f.ai(swing);
    const [first] = await f.waiting();
    await approved(f, first);
    const hurt = 900 - damageIn(first.summary);

    // The undo gives back one action, not two.
    expect(await f.ai(undoLast(f, 'Mira'), swing, swing)).toMatchObject([PENDING, PENDING, REFUSED]);
    const [undo, redo] = await f.waiting();
    expect([undo.tool, redo.tool]).toEqual(['undo_action', 'resolve_action']);
    expect(damageIn(redo.summary)).not.toBe(damageIn(first.summary));

    // The new attack alone cannot be paid for, and the DM hears why.
    await refused(f, redo, 'only 0 of 1 remain this turn');
    expect((await f.creature('Goblin')).hpCurrent).toBe(hurt);
    await approved(f, undo);
    expect((await f.creature('Goblin')).hpCurrent).toBe(900);
    await approved(f, redo);
    expect((await f.creature('Goblin')).hpCurrent).toBe(900 - damageIn(redo.summary));
  });

  it('after a rejected undo the new attack changes nothing, and undoing something else gives no action back', async () => {
    const f = await fight('Undo rejected');
    const swing: [string, object] = ['resolve_action', f.act('Mira', ['Goblin'])];
    await f.ai(swing);
    await approved(f, (await f.waiting())[0]);
    const { hpCurrent } = await f.creature('Goblin');
    await f.ai(undoLast(f, 'Mira'), swing);
    const [undo, redo] = await f.waiting();
    expect((await f.answer(undo.id, 'reject')).status).toBe(201);
    await refused(f, redo, 'only 0 of 1 remain this turn');
    expect((await f.creature('Goblin')).hpCurrent).toBe(hpCurrent);
    await f.answer(redo.id, 'reject');

    const riposte = f.act('Goblin', ['Mira'], { spec: { ...attack, cost: { slot: 'reaction' } } });
    await made(`encounters/${f.encounterId}/actions/resolve`, { ...riposte, encounterId: undefined });
    expect(await f.ai(undoLast(f, 'Goblin'), swing)).toMatchObject([PENDING, REFUSED]);
    expect(await f.waiting()).toHaveLength(1);
  });

  it('does not ask the DM about a second reaction in the same round', async () => {
    const f = await fight('Reactions');
    const riposte: [string, object] = ['resolve_action', f.act('Goblin', ['Mira'], { spec: { ...attack, cost: { slot: 'reaction' } } })];
    // One waits already; then it has been used; then the goblin's own turn has brought it back.
    expect(await f.ai(riposte, riposte)).toMatchObject([PENDING, REFUSED]);
    await approved(f, (await f.waiting())[0]);
    expect(await f.ai(riposte)).toMatchObject([REFUSED]);
    expect(told()).toContain('costs 1 reaction, but only 0 of 1 remain');
    expect(await f.waiting()).toHaveLength(0);
    // Its action is not affected, and may be rolled ahead.
    expect(await f.ai(['resolve_action', f.act('Goblin', ['Mira'])])).toMatchObject([PENDING]);
    await f.answer((await f.waiting())[0].id, 'reject');
    await pass(f, 2);
    expect(await f.ai(riposte)).toMatchObject([PENDING]);
  });

  it('does not ask the DM about a limited action or a spell that is used up', async () => {
    const f = await fight('Limited');
    const free = { ...attack, cost: { slot: '' } };
    const statblock = {
      ac: 14,
      actions: [
        { name: 'Breath', spec: { ...free, uses: { max: 1 } } },
        { name: 'Web', spec: { ...free, uses: { recharge: 'recharge-5-6' } } },
      ],
    };
    expect((await api('patch', `encounters/${f.encounterId}/combatants/${f.id.Goblin}`, { statblock })).status).toBe(200);
    const mira = (await f.creature('Mira')).characterId;
    expect((await api('patch', `characters/${mira}`, { spellSlots: { 1: { max: 1, used: 0 } } })).status).toBe(200);
    const breath: [string, object] = ['resolve_action', f.act('Goblin', ['Mira'], { actionName: 'Breath', spec: undefined })];
    const web: [string, object] = ['resolve_action', f.act('Goblin', ['Mira'], { actionName: 'Web', spec: undefined })];
    const spell: [string, object] = ['resolve_action', f.act('Mira', ['Goblin'], { spec: { ...free, uses: { spellLevel: 1 } } })];

    for (const [call, reason] of [[breath, 'has no uses remaining (1/'], [spell, 'level 1 spell slot']] as const) {
      expect(await f.ai(call, call)).toMatchObject([PENDING, REFUSED]);
      await approved(f, (await f.waiting())[0]);
      expect(await f.ai(call)).toMatchObject([REFUSED]);
      expect(told()).toContain(reason);
      // Taking it back gives it back.
      expect(await f.ai(undoLast(f, call === spell ? 'Mira' : 'Goblin'), call)).toMatchObject([PENDING, PENDING]);
      for (const entry of await f.waiting()) await approved(f, entry);
    }
    // A waiting rest or correction may give the slot back, so the DM decides.
    expect(await f.ai(['adjust_spell_slots', { characterId: mira, level: 1, delta: -1 }], spell)).toMatchObject([PENDING, PENDING]);
    for (const entry of await f.waiting()) await approved(f, entry);

    // What may recharge when the creature's turn begins can be rolled ahead.
    expect(await f.ai(web)).toMatchObject([PENDING]);
    await approved(f, (await f.waiting())[0]);
    expect(await f.ai(web)).toMatchObject([PENDING]);
  });

  it('one stored result waits only once', async () => {
    const f = await fight('Only once');
    await f.ai(['resolve_action', f.act('Goblin', ['Mira'], { commit: false })]);
    const { chainId } = db().get(sql`select id as chainId from action_pending_resolutions where encounter_id = ${f.encounterId}`) as { chainId: string };
    const apply: [string, object] = ['apply_action', { encounterId: f.encounterId, chainId }];
    expect(await f.ai(apply, apply)).toMatchObject([PENDING, REFUSED]);
    expect(told()).toContain('already waits for the DM');
    const queue = await f.waiting();
    expect(queue).toHaveLength(1);
    await approved(f, queue[0]);
    expect((await f.creature('Mira')).hpCurrent).toBe(900 - damageIn(queue[0].summary));
    expect(await f.ai(apply)).toMatchObject([REFUSED]);
  });

  it("a result rolled ahead fits the creature's next turn, and not the one after it", async () => {
    // The order is Mira, Goblin, lich. First rolled before the goblin's turn in a round, then after it.
    for (const passed of [0, 2]) {
      const f = await fight(`Ahead ${passed}`);
      await pass(f, passed);
      await f.ai(['resolve_action', f.act('Goblin', ['Mira'])]);
      const [entry] = await f.waiting();
      const untilItsTurn = passed === 0 ? 1 : 2;
      await pass(f, untilItsTurn + 3);
      await refused(f, entry, 'the turn has changed');
      expect((await f.creature('Mira')).hpCurrent).toBe(900);
      for (let i = 0; i < 3; i++) await made(`encounters/${f.encounterId}/undo-turn`);
      await approved(f, entry);
      expect((await f.creature('Mira')).hpCurrent).toBe(900 - damageIn(entry.summary));
    }
  });

  // While a change of turn waits, the early check says nothing: approval decides who can pay.
  const next = (f: Fight): [string, object] => ['next_turn', { encounterId: f.encounterId }];
  const swing = (f: Fight, actor: string, target: string, slot?: string): [string, object] =>
    ['resolve_action', f.act(actor, [target], slot ? { spec: { ...attack, cost: { slot } } } : {})];
  /** Mira against the goblin alone. */
  const duel = async (name: string) => {
    const f = await fight(name);
    expect((await api('delete', `encounters/${f.encounterId}/combatants/${f.id['Vashra the Lich']}`)).status).toBeLessThan(300);
    return f;
  };
  /** Approves everything that waits, in order, and checks what each creature has left. */
  const approveAll = async (f: Fight, before: Record<string, number>) => {
    const left = { ...before };
    for (const entry of await f.waiting()) {
      await approved(f, entry);
      const target = /— ([^:]+):/.exec(entry.summary ?? '')?.[1];
      if (target) left[target] -= damageIn(entry.summary);
    }
    for (const [who, hpCurrent] of Object.entries(left)) expect(await f.creature(who)).toMatchObject({ hpCurrent });
    return left;
  };

  it("a reaction before and after the creature's own turn both wait", async () => {
    const f = await fight('Two reactions');
    const riposte = swing(f, 'Goblin', 'Mira', 'reaction');
    expect(await f.ai(riposte, next(f), swing(f, 'Goblin', 'Mira'), next(f), riposte)).toMatchObject(Array(5).fill(PENDING));
    const { Mira } = await approveAll(f, { Mira: 900 });
    expect(Mira).toBeLessThan(900);
  });

  it('a second round can be queued in the same reply', async () => {
    const f = await duel('Two rounds');
    const round = [swing(f, 'Mira', 'Goblin'), next(f), swing(f, 'Goblin', 'Mira'), next(f)];
    expect(await f.ai(...round, ...round)).toMatchObject(Array(8).fill(PENDING));
    const queue = await f.waiting();
    await approveAll(f, { Mira: 900, Goblin: 900 });
    expect(queue.filter((entry) => entry.summary)).toHaveLength(4);
    expect((await api('get', `encounters/${f.encounterId}`)).body.round).toBe(3);
  });

  it('the next round can be queued when the DM has approved only a part while the AI still writes', async () => {
    const f = await duel('Half approved');
    const real = h.mock.stream.bind(h.mock);
    let asked = 0;
    let Goblin = 900;
    const stream: typeof h.mock.stream = async function* (req, opts) {
      if ((asked += 1) === 5) {
        const [first, turn] = await f.waiting();
        await approved(f, first);
        await approved(f, turn);
        Goblin -= damageIn(first.summary);
      }
      yield* real(req, opts);
    };
    jest.spyOn(h.mock, 'stream').mockImplementation(stream);
    const round = [swing(f, 'Mira', 'Goblin'), next(f), swing(f, 'Goblin', 'Mira')];
    expect(await f.ai(...round, next(f), ...round)).toMatchObject(Array(7).fill(PENDING));
    expect(Goblin).toBeLessThan(900);
    await approveAll(f, { Mira: 900, Goblin });
  });

  it('a legendary action waits when the new round that restores it waits too', async () => {
    const f = await duel('Legendary');
    const tail = { name: 'Tail', kind: 'legendary', spec: { ...attack, cost: { slot: 'legendary' } } };
    expect((await api('patch', `encounters/${f.encounterId}/combatants/${f.id.Goblin}`, { statblock: { ac: 14, actions: [tail] } })).status).toBe(200);
    const sweep: [string, object] = ['resolve_action', f.act('Goblin', ['Mira'], { actionName: 'Tail', spec: undefined })];
    expect(await f.ai(sweep, sweep, sweep, sweep)).toMatchObject([PENDING, PENDING, PENDING, REFUSED]);
    const left = await approveAll(f, { Mira: 900 });
    expect(await f.ai(sweep)).toMatchObject([REFUSED]);
    await pass(f);
    expect(await f.ai(swing(f, 'Goblin', 'Mira'), next(f), sweep)).toMatchObject([PENDING, PENDING, PENDING]);
    await approveAll(f, left);
  });

  it('a reaction waits when the removal of the creature whose turn it is waits too', async () => {
    const f = await fight('Removal');
    const riposte = swing(f, 'Goblin', 'Vashra the Lich', 'reaction');
    await f.ai(riposte);
    const left = await approveAll(f, { 'Vashra the Lich': 900 });
    const leave: [string, object] = ['remove_combatant', { encounterId: f.encounterId, combatantId: f.id.Mira }];
    expect(await f.ai(leave, riposte)).toMatchObject([PENDING, PENDING]);
    await approveAll(f, left);
  });

  it('before the fight starts, an action that was used does not block the one for the first turn', async () => {
    const f = await fight('Not started');
    const { id: encounterId } = await made(`campaigns/${f.campaignId}/encounters`, { name: 'Later' });
    const ids: number[] = [];
    for (const name of ['Wolf', 'Bear']) {
      const body = { kind: 'monster', name, hpMax: 900, statblock: { ac: 14 } };
      const res = await made(`encounters/${encounterId}/combatants`, body);
      ids.push(res.id ?? res.combatants.at(-1).id);
    }
    const bite: [string, object] = ['resolve_action', f.act('Goblin', [], { encounterId, actorCombatantId: ids[0], targetIds: [ids[1]] })];
    await f.ai(bite);
    await approved(f, (await f.waiting())[0]);
    expect(await f.ai(bite)).toMatchObject([PENDING]);
  });

  it('a correction is refused with advice, and waits once the DM has rejected the wrong attack', async () => {
    const f = await fight('Correction');
    const right = swing(f, 'Mira', 'Vashra the Lich');
    expect(await f.ai(swing(f, 'Mira', 'Goblin'), right)).toMatchObject([PENDING, REFUSED]);
    const advice = 'If this replaces an action that still waits, ask the DM to reject that one first.';
    expect(told()).toContain(advice);
    expect((await f.answer((await f.waiting())[0].id, 'reject')).status).toBe(201);
    expect(await f.ai(right)).toMatchObject([PENDING]);
    await approveAll(f, { Goblin: 900, 'Vashra the Lich': 900 });
    // Nothing waits any more, so there is nothing to reject.
    expect(await f.ai(right)).toMatchObject([REFUSED]);
    expect(told()).toContain('only 0 of 1 remain this turn');
    expect(told()).not.toContain(advice);
  });

  it.each<[string, string, (f: Fight) => unknown]>([
    ['the attacker left', 'Mira is no longer in this fight', (f) => api('delete', `encounters/${f.encounterId}/combatants/${f.id.Mira}`)],
    ['the target left', 'Goblin is no longer in this fight', (f) => api('delete', `encounters/${f.encounterId}/combatants/${f.id.Goblin}`)],
    ['the armor class changed', 'armor class of Goblin is now 19', (f) =>
      api('patch', `encounters/${f.encounterId}/combatants/${f.id.Goblin}`, { statblock: { ac: 19, dex: 10 } })],
    ['the fight ended', 'The fight has ended', (f) => api('post', `encounters/${f.encounterId}/end`)],
    ['the fight was deleted', 'This fight has been deleted', (f) => api('delete', `encounters/${f.encounterId}`)],
    ['the character was unlinked', 'not_queued', (f) =>
      db().run(sql`update combatants set character_id = null where id = ${f.id.Mira}`)],
  ])('the AI hears it when %s after it looked at a result, and its reply goes on', async (what, reason, change) => {
    const f = await fight(`Looked, then ${what}`);
    // The lich's turn, so that removing one of the others does not also change the turn.
    await pass(f, 2);
    const { characterId } = await f.creature('Mira');
    expect((await api('patch', `characters/${characterId}`, { actions: [{ name: 'Fire Bolt', spec: attack }] })).status).toBe(200);
    const preview = { ...f.act('Mira', ['Goblin'], { spec: undefined, commit: false }), encounterId: undefined };
    const { chainId } = await made(`encounters/${f.encounterId}/actions/resolve`, preview);
    const res = (await change(f)) as { status?: number };
    expect(res.status ?? 200).toBeLessThan(300);

    expect(await f.ai(['apply_action', { encounterId: f.encounterId, chainId }])).toMatchObject([REFUSED]);
    expect(told()).toContain('not_queued');
    expect(told()).toContain(reason);
    expect(await f.waiting()).toHaveLength(0);
  });

  it('a result rolled after a waiting change of turn fits the turn that begins with it', async () => {
    const f = await fight('After the turn');
    await f.ai(
      ['next_turn', { encounterId: f.encounterId }],
      ['resolve_action', f.act('Mira', ['Goblin'], { spec: { ...attack, cost: { slot: 'reaction' } } })],
    );
    for (const entry of await f.waiting()) await approved(f, entry);
    expect((await f.creature('Goblin')).hpCurrent).toBeLessThan(900);

    // It was still Mira's turn, says the table.
    await f.ai(['undo_turn', { encounterId: f.encounterId }], ['resolve_action', f.act('Mira', ['Goblin'])]);
    const { hpCurrent } = await f.creature('Goblin');
    for (const entry of await f.waiting()) await approved(f, entry);
    expect((await f.creature('Goblin')).hpCurrent).toBeLessThan(hpCurrent);
  });

  it('tells the DM when the action has been used up meanwhile, and keeps the entry', async () => {
    const f = await fight('Used up');
    await f.ai(['resolve_action', f.act('Mira', ['Goblin'])]);
    const queue = await f.waiting();
    await made(`encounters/${f.encounterId}/actions/resolve`, { ...f.act('Mira', ['Goblin']), encounterId: undefined });
    const { hpCurrent } = await f.creature('Goblin');
    await refused(f, queue[0], 'only 0 of 1 remain this turn');
    expect(await f.waiting()).toEqual(queue);
    expect((await f.creature('Goblin')).hpCurrent).toBe(hpCurrent);
  });

  it('Retry never rolls again for an action that was approved or was rejected', async () => {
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
    // While it waits there is no retry at all (#2452).
    expect((await h.lever(f.campaignId, 'nudge', {}, player)).body).toMatchObject({ code: 'AI_DM_WAITING_FOR_DM' });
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
    // Only an AI that acts alone goes on while something waits, so only its list can fill up.
    const approval = (enabled: boolean) => api('post', `campaigns/${f.campaignId}/ai-dm/collaborative`, { enabled });
    const { body: later } = await api('post', `campaigns/${f.campaignId}/encounters`, { name: 'Later', hidden: true });
    await approval(false);
    const start: [string, object] = ['begin_encounter', { encounterId: later.id }];
    for (let i = 0; i < MAX_PENDING_TOOL_CONFIRMATIONS / 2; i++) await f.ai(start, start);
    await approval(true);
    expect(await f.waiting()).toHaveLength(MAX_PENDING_TOOL_CONFIRMATIONS);
    expect(await f.ai(['resolve_action', f.act('Goblin', ['Mira'])])).toMatchObject([{ isError: true }]);
    expect(told()).toContain('approval_queue_full');
    expect(stored(f.encounterId)).toBe(0);
  });
});
