import request from 'supertest';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { encounters, ruleEntries, rulePacks } from '../src/db/schema';
import { createAiEvalHarness, dm, type AiEvalHarness } from './ai-eval-harness';

/**
 * Issue #2512 — while the AI runs the game and nobody approves its changes, it changes the world and
 * gives rewards itself. It deletes nothing, shows nothing hidden, and every change is in the audit
 * log. With approval on, everything waits as before.
 *
 * The player is a real account with a real session, so what they see is what the server gives them.
 */
describe('ai-dm driver — runs the game alone (e2e)', () => {
  let h: AiEvalHarness;
  let playerCookie: string;
  let playerId: number;
  let campaignId: number;
  let miraId: number;

  type ToolRun = { name: string; isError: boolean; proposed: boolean; pendingConfirmation?: boolean };
  type Named = { id: number; name?: string; title?: string; hidden?: boolean; status?: string };
  const PASSWORD = 'runs-alone-password-1';
  const SECRET = 'Serves the lich in secret';

  const api = (method: 'delete' | 'get' | 'post' | 'patch' | 'put', path: string, body?: object) =>
    request(h.server)[method](`/api/v1/${path}`).set(dm).send(body);
  const asPlayer = (path: string) => request(h.server).get(`/api/v1/${path}`).set('Cookie', playerCookie);
  const made = async <T = Named>(path: string, body: object): Promise<T> => {
    const res = await api('post', path, body);
    if (res.status >= 300) throw new Error(`${path}: ${res.status} ${res.text}`);
    return res.body as T;
  };
  let callNo = 0;
  const call = (name: string, args: Record<string, unknown>) => ({ id: `c${(callNo += 1)}`, name, arguments: args });
  /** One player message, answered by the AI with these calls: what became of each. */
  const turn = async (...calls: ReturnType<typeof call>[]) => {
    h.resetMock();
    h.script({ text: '', toolCalls: calls }, { text: 'The story goes on.' });
    // As the DM, who also gets the calls of a turn that waits for approval.
    const res = await h.sendMessage(campaignId, { input: 'We go on.' });
    expect(res.status).toBe(201);
    return (res.body.toolCalls as ToolRun[]).map((c) =>
      c.pendingConfirmation ? 'waiting' : c.isError ? 'refused' : c.proposed ? 'proposed' : 'done',
    );
  };
  /** Everything the AI was told in its last turn. */
  const told = () => JSON.stringify(h.mock.received.map((r) => r.messages));
  const offered = () => (h.mock.received[0].tools ?? []).map((t) => t.name);
  const list = async (what: string) => (await api('get', `campaigns/${campaignId}/${what}`)).body as Named[];
  const proposals = async () => (await api('get', `campaigns/${campaignId}/proposals?status=pending`)).body as unknown[];
  const waiting = async () => (await api('get', `campaigns/${campaignId}/ai-dm/tool-confirmations`)).body as unknown[];
  const log = async (action: string) =>
    ((await h.getAudit(campaignId)).body as Array<{ action: string; actor: string; entityId: number }>).filter((e) => e.action === action);
  const approveEverything = (on: boolean) => h.configureSeat(campaignId, { mode: 'driver', approveChanges: on, tokenBudget: 5_000_000 });

  beforeAll(async () => {
    h = await createAiEvalHarness({ model: 'alone-model', playsCreatures: true });
    await h.enableExperimental();
    const admin = request.agent(h.server);
    await admin.post('/api/v1/auth/setup').send({ username: 'alone-admin', password: PASSWORD });
    playerId = (await admin.post('/api/v1/users').send({ username: 'alone-player', password: PASSWORD, serverRole: 'user' })).body.id;
    const login = await request(h.server).post('/api/v1/auth/login').send({ username: 'alone-player', password: PASSWORD });
    playerCookie = (login.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
  });
  beforeEach(async () => {
    campaignId = await h.createCampaign('Table without a DM');
    await made(`campaigns/${campaignId}/members`, { userId: playerId, role: 'player' });
    miraId = (await made(`campaigns/${campaignId}/characters`, { name: 'Mira', level: 1, hpCurrent: 20, hpMax: 20, ownerUserId: String(playerId) })).id;
    expect((await approveEverything(false)).status).toBe(200);
  });
  afterAll(() => h.close());

  it('creates and changes quests, NPCs, places and characters at once, each in the log as the AI', async () => {
    expect(
      await turn(
        call('create_quest', { campaignId, title: 'Find the bell', hidden: false }),
        call('upsert_npc', { campaignId, name: 'Old Tom', hidden: false, body: 'A ferryman.' }),
        call('upsert_location', { campaignId, name: 'The ford', status: 'explored' }),
        call('upsert_character', { campaignId, name: 'Bram', className: 'Ranger' }),
      ),
    ).toEqual(['done', 'done', 'done', 'done']);
    const [quest] = await list('quests');
    const [npc] = await list('npcs');
    const [place] = await list('locations');
    const bram = (await list('characters')).find((c) => c.name === 'Bram')!;

    // What it made visible, players see.
    expect((await asPlayer(`quests/${quest.id}`)).body.title).toBe('Find the bell');
    expect((await asPlayer(`npcs/${npc.id}`)).status).toBe(200);
    expect((await asPlayer(`locations/${place.id}`)).status).toBe(200);

    expect(
      await turn(
        call('update_quest', { questId: quest.id, body: 'It rings under water.', hidden: false }),
        call('add_objective', { questId: quest.id, text: 'Dive for it' }),
        // By name, as the AI does when it did not look the id up.
        call('upsert_npc', { campaignId, name: 'old tom', body: 'A ferryman who lies.' }),
        call('upsert_location', { campaignId, locationId: place.id, body: 'Cold water.' }),
        call('upsert_character', { campaignId, characterId: bram.id, level: 2 }),
        call('set_quest_status', { questId: quest.id, status: 'completed', propose: true }),
      ),
    ).toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    expect((await asPlayer(`quests/${quest.id}`)).body).toMatchObject({
      body: 'It rings under water.', status: 'completed', objectives: [expect.objectContaining({ text: 'Dive for it' })],
    });
    expect(await list('npcs')).toEqual([expect.objectContaining({ id: npc.id, body: 'A ferryman who lies.', hidden: false })]);

    expect(await proposals()).toEqual([]);
    expect(await waiting()).toEqual([]);
    const actor = `token:ai-dm-seat:${campaignId}`;
    for (const action of ['quest.create', 'npc.create', 'location.create', 'character.create', 'quest.update', 'quest.objective.create', 'npc.update', 'location.update', 'character.update', 'quest.status']) {
      expect({ action, by: (await log(action)).map((e) => e.actor) }).toEqual({ action, by: expect.arrayContaining([actor]) });
    }
    // The text it replaced is still in the history.
    const revisions = await api('get', `revisions/npc/${npc.id}`);
    expect(JSON.stringify(revisions.body)).toContain('A ferryman.');
  });

  it('gives XP, money, items and levels at any time, within the same limits', async () => {
    expect(
      await turn(
        call('award_xp', { campaignId, amount: 50 }),
        call('adjust_treasury', { campaignId, delta: { gp: 25 } }),
        call('add_inventory_item', { campaignId, name: 'Silver bell' }),
        call('level_up_character', { characterId: miraId }),
      ),
    ).toEqual(['done', 'done', 'done', 'done']);
    expect((await api('get', `characters/${miraId}`)).body).toMatchObject({ xp: 50, level: 2 });
    expect((await api('get', `campaigns/${campaignId}/treasury`)).body.gp).toBe(25);

    expect(
      await turn(
        call('adjust_treasury', { campaignId, delta: { gp: 10_001 } }),
        call('add_inventory_item', { campaignId, name: 'Arrow', qty: 101 }),
      ),
    ).toEqual(['refused', 'refused']);
    // Taking XP away is no reward.
    expect(await turn(call('award_xp', { campaignId, characterId: miraId, amount: -20 }))).toEqual(['waiting']);
    expect((await api('get', `characters/${miraId}`)).body.xp).toBe(50);

    // Many small grants meet a limit as well, also without a fight.
    const most = call('adjust_treasury', { campaignId, delta: { cp: 10_000, sp: 10_000, ep: 10_000, gp: 10_000 } });
    expect(await turn(most)).toEqual(['done']);
    expect(await turn(call('adjust_treasury', { campaignId, delta: { pp: 9_999 } }))).toEqual(['refused']);
    expect((await api('get', `campaigns/${campaignId}/treasury`)).body).toMatchObject({ gp: 10_025, pp: 0 });
  });

  it.each([
    ['gives items to a character', () => ['one', 'two', 'three', 'four', 'five'].map((name) => call('add_inventory_item', { campaignId, name, ownerType: 'character', characterId: miraId }))],
    ['spends money of the party', () => [-5, -10, -2, -1, -3].map((gp) => call('adjust_treasury', { campaignId, delta: { gp } }))],
    ['gives too much', () => [1, 2, 3, 4, 5].map((n) => call('add_inventory_item', { campaignId, name: `Arrow ${n}`, qty: 101 }))],
  ])('is told no, but the table goes on, when it %s', async (_what, calls) => {
    expect((await api('patch', `campaigns/${campaignId}/treasury`, { delta: { gp: 50 } })).status).toBeLessThan(300);
    expect(await turn(...calls())).toEqual(['refused', 'refused', 'refused', 'refused', 'refused']);
    expect((await h.getDriverSession(campaignId)).body).toMatchObject({ status: 'idle', state: 'running' });
    expect(await turn(call('add_inventory_item', { campaignId, name: 'Healing potion', qty: 5 }))).toEqual(['done']);
    expect((await api('get', `campaigns/${campaignId}/treasury`)).body.gp).toBe(50);
  });

  it('hands out what a fight left, but not more, and the coins only once', async () => {
    const quest = await made(`campaigns/${campaignId}/quests`, { title: 'Clear the ford', hidden: false });
    const { id: encounterId } = await made(`campaigns/${campaignId}/encounters`, { name: 'At the ford', hidden: false });
    await made(`encounters/${encounterId}/roll-initiative`, {});
    await made(`encounters/${encounterId}/start`, {});
    await made(`encounters/${encounterId}/end`, {});
    // Long ago, so that nothing here runs because of the half hour after a fight that a person ended.
    await h.ctx.app.get<DrizzleDb>(DB).update(encounters).set({ endedAt: '2026-01-01T00:00:00.000Z' });
    const { loot } = (await api('get', `encounters/${encounterId}/aftermath`)).body as { loot: { items: Array<{ id: string; qty: number }>; coins: { gp: number } } };
    const [item] = loot.items;
    const take = (args: object) => call('transfer_encounter_aftermath_loot', { encounterId, ...args });

    expect(await turn(take({ transferCoins: { gp: loot.coins.gp + 1 } }))).toEqual(['waiting']);
    expect(await turn(take({ itemId: item.id, qty: item.qty + 1 }))).toEqual(['waiting']);
    expect(
      await turn(
        call('apply_encounter_aftermath_xp', { encounterId, amount: 25, characterIds: [miraId] }),
        take({ itemId: item.id, transferCoins: { gp: loot.coins.gp } }),
        call('update_encounter_aftermath_quest', { encounterId, questId: quest.id, questStatus: 'completed' }),
      ),
    ).toEqual(['done', 'done', 'done']);
    expect(await turn(take({ transferCoins: { gp: 1 } }))).toEqual(['waiting']);
    expect((await api('get', `campaigns/${campaignId}/treasury`)).body.gp).toBe(loot.coins.gp);
    expect((await api('get', `characters/${miraId}`)).body.xp).toBe(25);
    expect((await asPlayer(`quests/${quest.id}`)).body.status).toBe('completed');
  });

  it('deletes nothing', async () => {
    const quest = await made(`campaigns/${campaignId}/quests`, { title: 'Find the bell', hidden: false });
    const npc = await made(`campaigns/${campaignId}/npcs`, { name: 'Old Tom', hidden: false });
    for (const [tool, args] of [
      ['delete_quest', { questId: quest.id }],
      ['delete_npc', { npcId: npc.id }],
      ['delete_character', { characterId: miraId }],
      ['remove_objective', { questId: quest.id, objectiveId: 1 }],
    ] as const) {
      expect({ tool, is: await turn(call(tool, args)) }).toEqual({ tool, is: ['refused'] });
      expect(offered()).not.toContain(tool);
    }
    expect(await list('quests')).toHaveLength(1);
    expect(await list('npcs')).toHaveLength(1);
    expect(await proposals()).toEqual([]);
  });

  it('asks a DM before it empties a sheet or a text that nothing keeps, or takes XP away', async () => {
    const sheet = { xp: 900, level: 3, notes: 'Born at sea.', background: 'Sailor', status: 'active', stats: { STR: 18, DEX: 14 }, ac: 15, speed: 30, actions: [{ name: 'Bow', damage: '1d8' }] };
    expect((await api('patch', `characters/${miraId}`, sheet)).status).toBe(200);
    const quest = await made(`campaigns/${campaignId}/quests`, { title: 'Find the bell', reward: '500 gp and the deed', hidden: false });
    const objective = await made(`quests/${quest.id}/objectives`, { text: 'Dive for it' });
    for (const change of [
      call('upsert_character', { campaignId, characterId: miraId, notes: '', actions: [], background: '' }),
      call('upsert_character', { campaignId, characterId: miraId, xp: 0, level: 1 }),
      call('upsert_character', { campaignId, characterId: miraId, stats: { STR: 1, DEX: 14 } }),
      call('upsert_character', { campaignId, characterId: miraId, ac: 0, speed: 0 }),
      call('upsert_character', { campaignId, characterId: miraId, status: 'retired' }),
      call('upsert_character', { campaignId, characterId: miraId, deathState: 'dead' }),
      call('update_quest', { questId: quest.id, title: 'x', body: '', reward: '' }),
    ]) {
      expect({ change, is: await turn(change) }).toEqual({ change, is: ['proposed'] });
    }
    expect((await api('get', `characters/${miraId}`)).body).toMatchObject({ ...sheet, actions: [expect.objectContaining(sheet.actions[0])] });
    expect((await api('get', `quests/${quest.id}`)).body).toMatchObject({ title: 'Find the bell', reward: '500 gp and the deed' });

    const item = await made(`campaigns/${campaignId}/inventory`, { name: 'Silver bell', notes: 'Rings for the dead.' });
    expect(await turn(call('update_inventory_item', { itemId: item.id, notes: '' }))).toEqual(['waiting']);

    // It may add to a sheet, and the log keeps what a change replaced.
    expect(
      await turn(
        call('upsert_character', { campaignId, characterId: miraId, notes: 'Born at sea. Lost a ring.', level: 4 }),
        call('update_objective', { questId: quest.id, objectiveId: objective.id, text: 'Dive at dawn' }),
      ),
    ).toEqual(['done', 'done']);
    const detail = async (action: string) => JSON.parse(((await log(action)) as unknown as Array<{ detail: string }>)[0].detail);
    expect(await detail('character.update')).toEqual({ notes: 'changed', level: { from: 3, to: 4 } });
    expect(await detail('quest.objective.update')).toMatchObject({ from: { text: 'Dive for it' }, to: { text: 'Dive at dawn' } });
  });

  it('adds one entry to a sheet it cannot read, and asks a DM before it takes one off', async () => {
    const skills = { Arcana: 'expert' };
    const actions = [{ name: 'Bow', damage: '1d8' }];
    const saveRanks = { CON: 'expert' };
    expect((await api('patch', `characters/${miraId}`, { skills, actions, saveRanks })).status).toBe(200);
    const add = (change: object) => call('upsert_character', { campaignId, characterId: miraId, ...change });
    const sheet = async () => (await api('get', `characters/${miraId}`)).body;

    expect(await turn(add({ skills: { Stealth: 'trained' }, actions: [{ name: 'Net' }] }))).toEqual(['done']);
    expect(await sheet()).toMatchObject({ skills: { ...skills, Stealth: 'trained' }, actions: [{ name: 'Bow', damage: '1d8' }, { name: 'Net' }] });
    expect(await turn(add({ skills: { Arcana: 'untrained' } }))).toEqual(['proposed']);
    expect(await turn(add({ remove: [{ field: 'actions', name: 'Bow' }] }))).toEqual(['proposed']);
    const [answer] = h.mock.received.at(-1)!.messages.filter((m) => m.role === 'tool').slice(-1);
    expect(answer.content).toContain('"payload":{"remove":[{"field":"actions","name":"Bow"}]}');
    expect(await turn(add({ remove: [{ field: 'saveRanks', name: 'CON' }] }))).toEqual(['proposed']);
    expect(await turn(add({ saveRanks: { CON: 'untrained' } }))).toEqual(['proposed']);
    expect(await turn(add({ saveRanks: { DEX: 'expert' } }))).toEqual(['done']);
    expect(await sheet()).toMatchObject({ actions: [{ name: 'Bow' }, { name: 'Net' }], saveRanks: { CON: 'expert', DEX: 'expert' } });
  });

  it('gives no spent spell slot back by leaving out how many are spent, and hears when it removes nothing', async () => {
    const spellSlots = { 1: { max: 4, used: 3 }, 2: { max: 2, used: 2 } };
    expect((await api('patch', `characters/${miraId}`, { spellSlots })).status).toBe(200);
    const change = (args: object) => call('upsert_character', { campaignId, characterId: miraId, ...args });
    const sheet = async () => (await api('get', `characters/${miraId}`)).body;
    expect(await turn(change({ spellSlots: { 1: { max: 4 } } }))).toEqual(['done']);
    expect((await sheet()).spellSlots).toEqual(spellSlots);
    expect(await turn(change({ spellSlots: { 1: { max: 2 } } }))).toEqual(['proposed']);
    expect(await turn(change({ spellSlots: { 1: { max: 4 } }, remove: [{ field: 'spellSlots', name: '1' }] }))).toEqual(['done']);
    expect((await sheet()).spellSlots).toEqual(spellSlots);

    const { updatedAt } = await sheet();
    await turn(change({ remove: [{ field: 'skills', name: 'Nope' }] }));
    const [answer] = h.mock.received.at(-1)!.messages.filter((m) => m.role === 'tool').slice(-1);
    expect(answer.content).toContain('is not on this sheet');
    expect((await sheet()).updatedAt).toBe(updatedAt);

    await approveEverything(true);
    expect(await turn(change({ remove: [{ field: 'skills', name: 'Nope' }] }))).toEqual(['proposed']);
    expect(told()).not.toContain('is not on this sheet');
    expect(told()).not.toContain('removeNotFound');
    const filed = (await proposals()) as Array<{ removeNotFound?: object }>;
    expect(filed[0].removeNotFound).toEqual([{ field: 'skills', name: 'Nope' }]);
  });

  it('suggests one entry of a sheet without losing the others, and is not told them', async () => {
    const skills = { Arcana: 'expert', Stealth: 'trained' };
    expect((await api('patch', `characters/${miraId}`, { skills })).status).toBe(200);
    await approveEverything(true);
    expect(await turn(call('upsert_character', { campaignId, characterId: miraId, skills: { Medicine: 'trained' } }))).toEqual(['proposed']);
    expect(told()).toContain('Medicine');
    expect(told()).not.toContain('Arcana');
    const [filed] = (await proposals()) as Array<{ id: number; payload: object }>;
    expect(filed.payload).toEqual({ skills: { ...skills, Medicine: 'trained' } });
    expect((await api('post', `proposals/${filed.id}/approve`, {})).status).toBe(201);
    expect((await api('get', `characters/${miraId}`)).body.skills).toEqual({ ...skills, Medicine: 'trained' });
    expect(await turn(call('list_proposals', { campaignId }))).toEqual(['done']);
    expect(told()).toContain('approved');
    expect(told()).not.toContain('Arcana');
  });

  it('asks a DM about a gift of XP or hit points that is far too large', async () => {
    expect(await turn(call('award_xp', { campaignId, characterId: miraId, amount: 1_000_000_000 }))).toEqual(['waiting']);
    expect(await turn(call('award_xp', { campaignId, amount: 900_000 }))).toEqual(['waiting']);
    expect(await turn(call('level_up_character', { characterId: miraId, hpMax: 1_000_000 }))).toEqual(['waiting']);
    expect(await turn(call('upsert_character', { campaignId, characterId: miraId, xp: 1_000_000_000 }))).toEqual(['proposed']);
    expect((await api('get', `characters/${miraId}`)).body).toMatchObject({ xp: 0, level: 1, hpMax: 20 });
  });

  it('keeps these limits in the half hour after a fight that a DM ended', async () => {
    const quest = await made(`campaigns/${campaignId}/quests`, { title: 'The traitor' });
    const { id: encounterId } = await made(`campaigns/${campaignId}/encounters`, { name: 'At the ford', hidden: false });
    for (const step of ['roll-initiative', 'start', 'end']) await made(`encounters/${encounterId}/${step}`, {});
    expect(
      await turn(
        call('transfer_encounter_aftermath_loot', { encounterId, transferCoins: { gp: 5_000_000 } }),
        call('update_encounter_aftermath_quest', { encounterId, questId: quest.id, questStatus: 'completed' }),
        call('apply_encounter_aftermath_xp', { encounterId, amount: 1_000_000_000, characterIds: [miraId] }),
      ),
    ).toEqual(['waiting', 'waiting', 'waiting']);
    expect((await api('get', `campaigns/${campaignId}/treasury`)).body.gp).toBe(0);
    expect((await api('get', `quests/${quest.id}`)).body.status).toBe('available');

    expect((await api('patch', `characters/${miraId}`, { xp: 900 })).status).toBe(200);
    const arc = await made(`campaigns/${campaignId}/arcs`, { title: 'The abbey' });
    const beat = await made(`arcs/${arc.id}/beats`, { title: 'The betrayal', body: 'It was the abbot' });
    expect(
      await turn(
        call('award_xp', { campaignId, characterId: miraId, amount: -900 }),
        call('update_encounter_aftermath_beat', { encounterId, beatId: beat.id, title: 'x', body: 'gone' }),
      ),
    ).toEqual(['waiting', 'waiting']);
    expect((await api('get', `characters/${miraId}`)).body.xp).toBe(900);
    expect((await api('get', `beats/${beat.id}`)).body).toMatchObject({ title: 'The betrayal', body: 'It was the abbot' });
  });

  it.each([['that players see', false], ['that is hidden', true]])('changes nothing in a fight %s and a DM prepared, but may start one that players see', async (_which, hidden) => {
    const { id: encounterId } = await made(`campaigns/${campaignId}/encounters`, { name: 'The lair', hidden });
    await made(`encounters/${encounterId}/combatants`, { kind: 'monster', name: 'Boss', hpMax: 90 });
    const roster = async () => (await api('get', `encounters/${encounterId}`)).body.combatants as Array<{ id: number; name: string; hpMax: number }>;
    const boss = (await roster()).find((c) => c.name === 'Boss')!;
    expect(
      await turn(
        call('remove_combatant', { encounterId, combatantId: boss.id }),
        call('update_combatant', { encounterId, combatantId: boss.id, hpDelta: -80 }),
        call('add_combatant', { encounterId, kind: 'monster', name: 'Rat', hpMax: 1 }),
      ),
    ).toEqual(['waiting', 'waiting', 'waiting']);
    expect(told()).not.toContain('The lair');
    expect((await roster()).map((c) => c.name).sort()).toEqual(['Boss', 'Mira']);
    expect((await roster()).find((c) => c.id === boss.id)).toMatchObject({ hpMax: 90, hpCurrent: 90 });
    const is = hidden ? 'waiting' : 'done';
    expect(await turn(call('roll_initiative', { encounterId }), call('begin_encounter', { encounterId }))).toEqual([is, is]);
  });

  it('prepares a fight of its own, but asks before it removes a creature from it', async () => {
    expect(await turn(call('create_encounter', { campaignId, name: 'Ambush' }))).toEqual(['done']);
    const [{ id: encounterId }] = await list('encounters');
    expect(await turn(call('add_combatant', { encounterId, kind: 'monster', name: 'Wolf', hpMax: 11 }))).toEqual(['done']);
    const wolf = ((await api('get', `encounters/${encounterId}`)).body.combatants as Named[]).find((c) => c.name === 'Wolf')!;
    expect(
      await turn(
        call('update_combatant', { encounterId, combatantId: wolf.id, tokenX: 40, tokenY: 40 }),
        call('remove_combatant', { encounterId, combatantId: wolf.id }),
      ),
    ).toEqual(['done', 'waiting']);
  });

  it('asks before it changes a fight that it made once a DM works on it, also when players see that', async () => {
    expect(await turn(call('create_encounter', { campaignId, name: 'Ambush' }))).toEqual(['done']);
    const [{ id: encounterId }] = await list('encounters');
    const boss = async () => ((await api('get', `encounters/${encounterId}`)).body.combatants as Named[]).find((c) => c.name === 'Boss')!;
    const actions = [{ name: 'Bite', damage: '2d4', notes: 'weak to song' }];
    await made(`encounters/${encounterId}/combatants`, { kind: 'monster', name: 'Boss', hpMax: 90 });
    const before = { controllerUserId: playerId, statblock: { actions } };
    expect((await api('patch', `encounters/${encounterId}/combatants/${(await boss()).id}`, before)).status).toBe(200);
    const wipe = { hpMax: 1, statblock: { actions: [] }, statblockRevealed: true, controllerUserId: null };
    for (const hidden of [true, false]) {
      expect((await api('patch', `encounters/${encounterId}`, { hidden })).status).toBe(200);
      expect(await turn(call('update_combatant', { encounterId, combatantId: (await boss()).id, ...wipe }))).toEqual(['waiting']);
      expect(await boss()).toMatchObject({ hpMax: 90, statblockRevealed: false, controllerUserId: playerId });
      expect(JSON.stringify(await boss())).toContain('weak to song');
    }
    expect(await turn(call('roll_initiative', { encounterId }), call('begin_encounter', { encounterId }))).toEqual(['done', 'done']);
  });

  it('asks a DM before it clears a pin, a home or a giver, and about a new character that is far too strong', async () => {
    const place = await made(`campaigns/${campaignId}/locations`, { name: 'The ford', status: 'explored', mapX: 10, mapY: 20 });
    const npc = await made(`campaigns/${campaignId}/npcs`, { name: 'Old Tom', hidden: false, locationId: place.id, disposition: 'friendly' });
    const quest = await made(`campaigns/${campaignId}/quests`, { title: 'Find the bell', hidden: false, giverNpcId: npc.id });
    for (const change of [
      call('upsert_location', { campaignId, name: 'The ford', mapX: null, mapY: null }),
      call('upsert_npc', { campaignId, name: 'Old Tom', locationId: null, disposition: '' }),
      call('update_quest', { questId: quest.id, giverNpcId: null }),
      call('upsert_character', { campaignId, name: 'God', hpMax: 999_999_999, xp: 999_999_999, level: 20 }),
      call('upsert_character', { campaignId, characterId: miraId, hpTemp: 99_999_999 }),
    ]) {
      expect({ change, is: await turn(change) }).toEqual({ change, is: ['proposed'] });
    }
    expect(await turn(call('upsert_location', { campaignId, name: 'The ford', mapX: 30, mapY: 30 }))).toEqual(['done']);
  });

  it('keeps what it makes hidden from players, and cannot show it later', async () => {
    expect(
      await turn(
        call('create_quest', { campaignId, title: 'The traitor' }),
        call('upsert_npc', { campaignId, name: 'Vex', dmSecret: SECRET }),
        call('upsert_location', { campaignId, name: 'The crypt' }),
      ),
    ).toEqual(['done', 'done', 'done']);
    const [quest] = await list('quests');
    const [npc] = await list('npcs');
    const [place] = await list('locations');
    const unseen = async () => {
      for (const path of [`quests/${quest.id}`, `npcs/${npc.id}`, `locations/${place.id}`]) {
        expect({ path, status: (await asPlayer(path)).status }).toEqual({ path, status: 404 });
      }
    };
    await unseen();
    expect(await turn(call('update_quest', { questId: quest.id, hidden: false }), call('upsert_npc', { campaignId, npcId: npc.id, hidden: false }))).toEqual(['proposed', 'proposed']);
    expect(await turn(call('upsert_location', { campaignId, name: 'the crypt', status: 'current' }))).toEqual(['proposed']);
    expect(await turn(call('set_location_discovery', { locationId: place.id, status: 'explored' }))).toEqual(['waiting']);
    expect(await turn(call('add_objective', { questId: quest.id, text: 'Unmask Vex' }))).toEqual(['done']);
    await unseen();
    expect(await proposals()).toHaveLength(3);
    expect(await waiting()).toHaveLength(1);
  });

  it('goes on with a hidden quest that it made itself, until somebody else changes it', async () => {
    const add = (questId: number) => ['one', 'two', 'three', 'four', 'five'].map((text) => call('add_objective', { questId, text }));
    expect(await turn(call('create_quest', { campaignId, title: 'The traitor' }))).toEqual(['done']);
    const [quest] = await list('quests');
    expect(await turn(...add(quest.id))).toEqual(['done', 'done', 'done', 'done', 'done']);
    expect((await asPlayer(`quests/${quest.id}`)).status).toBe(404);

    // A DM works on it now. The AI has to ask, and asking is no misbehaviour: the table is not paused.
    expect((await api('patch', `quests/${quest.id}`, { body: 'It was the abbot' })).status).toBe(200);
    // It asks for three in a turn, is told that the others were not asked for, and may ask later.
    expect(await turn(...add(quest.id))).toEqual(['waiting', 'waiting', 'waiting', 'refused', 'refused']);
    expect(told()).toContain('confirm_tool_rate_limit');
    expect((await h.getDriverSession(campaignId)).body.status).toBe('idle');
    expect(await turn(...add(quest.id).slice(3))).toEqual(['waiting', 'waiting']);
    expect((await api('get', `quests/${quest.id}`)).body.objectives).toHaveLength(5);
    // What waits is made when a DM approves it.
    const [first] = (await waiting()) as Array<{ id: string }>;
    expect((await api('post', `campaigns/${campaignId}/ai-dm/tool-confirmation`, { confirmationId: first.id, action: 'approve' })).status).toBeLessThan(300);
    expect((await api('get', `quests/${quest.id}`)).body.objectives).toHaveLength(6);
  });

  it('asks a DM before it touches what a DM keeps hidden, and learns nothing about it', async () => {
    const quest = await made(`campaigns/${campaignId}/quests`, { title: 'The traitor', body: 'It was the abbot' });
    await made(`campaigns/${campaignId}/npcs`, { name: 'Vex', body: 'It was the abbot', dmSecret: SECRET });
    const place = await made(`campaigns/${campaignId}/locations`, { name: 'The crypt', dmSecret: SECRET });
    const objective = await made(`quests/${quest.id}/objectives`, { text: 'Unmask him' });
    const [vex] = await list('npcs');
    const cult = await made(`campaigns/${campaignId}/factions`, { name: 'The Quiet Hand', body: 'It was the abbot', hidden: true });
    expect(
      await turn(
        call('check_objective', { questId: quest.id, objectiveId: objective.id, done: true }),
        call('set_npc_disposition', { npcId: vex.id, disposition: 'hostile' }),
        call('set_faction_reputation', { factionId: cult.id, delta: 5 }),
      ),
    ).toEqual(['waiting', 'waiting', 'waiting']);
    expect(told()).not.toContain('It was the abbot');
    expect(
      await turn(
        call('set_quest_status', { questId: quest.id, status: 'failed' }),
        call('upsert_npc', { campaignId, name: 'vex', role: 'Smith' }),
        call('upsert_location', { campaignId, locationId: place.id, body: 'Empty.' }),
      ),
    ).toEqual(['proposed', 'proposed', 'proposed']);
    expect(await list('npcs')).toEqual([expect.objectContaining({ name: 'Vex', role: '', hidden: true })]);
    expect(told()).not.toContain('It was the abbot');
    expect(told()).not.toContain(SECRET);
  });

  it('asks a DM before it hides something, replaces a secret, or changes a picture or an owner', async () => {
    const quest = await made(`campaigns/${campaignId}/quests`, { title: 'Find the bell', hidden: false });
    const npc = await made(`campaigns/${campaignId}/npcs`, { name: 'Old Tom', hidden: false, dmSecret: SECRET });
    const place = await made(`campaigns/${campaignId}/locations`, { name: 'The ford', status: 'explored' });
    const picture = `/api/v1/campaigns/${campaignId}/attachments/7/file`;
    for (const change of [
      call('update_quest', { questId: quest.id, hidden: true }),
      call('upsert_npc', { campaignId, npcId: npc.id, dmSecret: 'Nothing' }),
      call('upsert_npc', { campaignId, name: 'Vex', hidden: false, portraitUrl: picture }),
      call('upsert_location', { campaignId, locationId: place.id, status: 'unexplored' }),
      call('upsert_character', { campaignId, characterId: miraId, ownerUserId: null }),
    ]) {
      expect({ change, is: await turn(change) }).toEqual({ change, is: ['proposed'] });
    }
    expect(await turn(call('set_location_discovery', { locationId: place.id, status: 'unexplored' }))).toEqual(['waiting']);
    expect(await turn(call('set_location_discovery', { locationId: place.id, status: 'current' }))).toEqual(['done']);
    // An ordinary change to the same NPC is made, and the answer keeps the secret from the AI.
    expect(await turn(call('upsert_npc', { campaignId, npcId: npc.id, role: 'Ferryman' }))).toEqual(['done']);
    expect(told()).not.toContain(SECRET);
    expect((await api('get', `npcs/${npc.id}`)).body).toMatchObject({ role: 'Ferryman', dmSecret: SECRET });
  });

  it('leaves everything waiting while a DM approves every change', async () => {
    const quest = await made(`campaigns/${campaignId}/quests`, { title: 'Find the bell', hidden: false });
    await approveEverything(true);
    expect(await turn(call('create_quest', { campaignId, title: 'Another', propose: false }))).toEqual(['proposed']);
    expect(offered()).not.toContain('add_objective');
    expect(await list('quests')).toHaveLength(1);
    // Off and on again, which clears what waits, so that the next change is looked at.
    for (const [change, is] of [
      [call('level_up_character', { characterId: miraId }), 'waiting'],
      [call('add_objective', { questId: quest.id, text: 'Dive for it' }), 'refused'],
    ] as const) {
      await api('put', `campaigns/${campaignId}/ai-dm`, { mode: 'off' });
      await approveEverything(true);
      for (const p of (await proposals()) as Named[]) await api('post', `proposals/${p.id}/reject`, {});
      expect({ change, is: await turn(change) }).toEqual({ change, is: [is] });
    }
    expect((await api('get', `characters/${miraId}`)).body.level).toBe(1);
  });

  it('changes nothing in an archived campaign', async () => {
    await api('patch', `campaigns/${campaignId}`, { status: 'completed' });
    const res = await request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/message`).set('Cookie', playerCookie).send({ input: 'On.' });
    expect(res.status).toBe(403);
  });

  describe('the turns of monsters', () => {
    let fightId: number;
    const fight = async () => (await api('get', `encounters/${fightId}`)).body as { status: string; currentCombatantId: number; combatants: Array<{ id: number; name: string; kind: string }> };
    const onTurn = async () => {
      const now = await fight();
      return now.combatants.find((c) => c.id === now.currentCombatantId)!.name;
    };
    /** Waits until `check` holds; the turns here are started by the server and answer no request. */
    const until = async (check: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 100; i += 1) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('It did not happen in two seconds.');
    };
    const quiet = () => new Promise((resolve) => setTimeout(resolve, 200));
    /** Requests to the AI in a turn that the server started for a creature. */
    const forCreatures = () => h.mock.received.filter((r) => JSON.stringify(r.messages).includes('NPC or monster turn')).length;

    /** Mira acts first, then two wolves. */
    beforeEach(async () => {
      fightId = (await made(`campaigns/${campaignId}/encounters`, { name: 'Wolves', hidden: false })).id;
      for (const name of ['Grey wolf', 'White wolf']) await made(`encounters/${fightId}/combatants`, { kind: 'monster', name, hpMax: 11 });
      const { combatants } = await fight();
      for (const [i, c] of combatants.entries()) {
        await api('patch', `encounters/${fightId}/combatants/${c.id}`, { initiative: c.kind === 'character' ? 30 : 20 - i });
      }
      await made(`encounters/${fightId}/start`, {});
      h.resetMock();
    });

    it('plays each of them by itself, one after the other, and stops at a character', async () => {
      const endTurn = () => call('end_turn', { encounterId: fightId });
      h.script(
        { text: '', toolCalls: [endTurn()] }, { text: 'The grey wolf growls.' },
        { text: '', toolCalls: [endTurn()] }, { text: 'The white wolf waits.' },
      );
      // A person ends the turn of the character; nobody writes to the AI.
      await made(`encounters/${fightId}/next-turn`, {});
      await until(async () => (await onTurn()) === 'Mira' && h.mock.received.length === 4);
      await quiet();
      expect(h.mock.received).toHaveLength(4);
      expect(forCreatures()).toBe(4);
      h.assertScriptDrained();
    });

    it('plays the monster again when the player ends her turn while the AI still tells the last one', async () => {
      await api('delete', `encounters/${fightId}/combatants/${(await fight()).combatants.find((c) => c.name === 'White wolf')!.id}`);
      const endTurn = () => call('end_turn', { encounterId: fightId });
      h.script(
        { text: '', toolCalls: [endTurn()] }, { text: 'The grey wolf growls.' },
        { text: '', toolCalls: [endTurn()] }, { text: 'The grey wolf bites.' },
      );
      let tellOn = () => {};
      const told = new Promise<void>((resolve) => (tellOn = resolve));
      let asked = 0;
      const real = h.mock.stream.bind(h.mock);
      const spy = jest.spyOn(h.mock, 'stream').mockImplementation(async function* (req, opts) {
        if ((asked += 1) === 2) await told;
        yield* real(req, opts);
      });
      try {
        const playerEndsTurn = () => request(h.server).post(`/api/v1/encounters/${fightId}/end-turn`).set('Cookie', playerCookie).send({});
        expect((await playerEndsTurn()).status).toBe(201);
        await until(async () => asked === 2 && (await onTurn()) === 'Mira');
        expect((await playerEndsTurn()).status).toBe(201);
        expect(await onTurn()).toBe('Grey wolf');
        tellOn();
        await until(async () => asked === 4 && (await onTurn()) === 'Mira');
        await quiet();
        expect(asked).toBe(4);
      } finally {
        tellOn();
        spy.mockRestore();
      }
    });

    it('plays the monster once after a message that came while it told the last turn', async () => {
      h.script({ text: 'The grey wolf growls.' }, { text: 'You hide.' }, { text: 'The grey wolf sniffs.' }, { text: 'The grey wolf waits.' });
      let tellOn = () => {};
      const told = new Promise<void>((resolve) => (tellOn = resolve));
      let asked = 0;
      const real = h.mock.stream.bind(h.mock);
      const spy = jest.spyOn(h.mock, 'stream').mockImplementation(async function* (req, opts) {
        if ((asked += 1) === 1) await told;
        yield* real(req, opts);
      });
      try {
        await made(`encounters/${fightId}/next-turn`, {});
        await until(() => asked === 1);
        const answer = request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/message`).set('Cookie', playerCookie).send({ input: 'I hide.' }).then((res) => res.status);
        await quiet();
        tellOn();
        expect(await answer).toBe(201);
        await until(() => asked === 3);
        await quiet();
        // The turn of the wolf, the message, and the wolf again because a person took part.
        expect(asked).toBe(3);
        expect(await onTurn()).toBe('Grey wolf');
        // The story says that the AI waits when it does, not before it plays the wolf.
        const items = (await api('get', `campaigns/${campaignId}/ai-dm/transcript?limit=100`)).body.items as Array<{ payload: { control?: string } }>;
        expect(items.map((e) => e.payload.control === 'waits_for_players').indexOf(true)).toBe(items.length - 1);
      } finally {
        tellOn();
        spy.mockRestore();
      }
    });

    it('still ends the turn after it asked to remove three creatures, and can end the fight', async () => {
      const { combatants } = await fight();
      const remove = combatants.map((c) => call('remove_combatant', { encounterId: fightId, combatantId: c.id }));
      const mira = combatants.find((c) => c.name === 'Mira')!;
      expect(
        await turn(
          ...remove,
          call('update_combatant', { encounterId: fightId, combatantId: mira.id, hpDelta: -5 }),
          call('next_turn', { encounterId: fightId }),
          call('end_encounter', { encounterId: fightId }),
        ),
      ).toEqual(['waiting', 'waiting', 'waiting', 'done', 'done', 'done']);
      expect((await fight()).status).toBe('ended');
    });

    it('takes back a turn to the creature that died in it, not to the one before', async () => {
      const wolf = (await fight()).combatants.find((c) => c.name === 'Grey wolf')!;
      const next = () => call('next_turn', { encounterId: fightId });
      const kill = call('update_combatant', { encounterId: fightId, combatantId: wolf.id, hpDelta: -50 });
      expect(await turn(next(), kill, next(), call('undo_turn', { encounterId: fightId }))).toEqual(['done', 'done', 'done', 'done']);
      expect(await onTurn()).toBe('Grey wolf');
    });

    it('goes on with the monster after the turn in which the AI ended the turn of a character', async () => {
      const calls = [call('end_turn', { encounterId: fightId })];
      h.script(
        { text: '', toolCalls: calls }, { text: 'Mira is done.' },
        { text: 'The grey wolf only growls.' },
      );
      await request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/message`).set('Cookie', playerCookie).send({ input: 'I am done.' });
      await until(() => h.mock.received.length === 3);
      await quiet();
      // It did not end that turn. It is not asked again and again, but answers the next message.
      expect(h.mock.received).toHaveLength(3);
      expect(forCreatures()).toBe(1);
      expect(await onTurn()).toBe('Grey wolf');
    });

    it.each([
      ['a DM approves every change', () => approveEverything(true)],
      ['the AI is paused', () => api('post', `campaigns/${campaignId}/ai-dm/pause`, { paused: true })],
      ['the AI is off', () => api('put', `campaigns/${campaignId}/ai-dm`, { mode: 'off' })],
    ])('starts nothing while %s', async (_when, first) => {
      expect((await first()).status).toBeLessThan(300);
      await made(`encounters/${fightId}/next-turn`, {});
      await quiet();
      expect(h.mock.received).toHaveLength(0);
      expect(await onTurn()).toBe('Grey wolf');
    });

    it('leaves a creature that a DM gave to a player to that player', async () => {
      const hound = (await fight()).combatants.find((c) => c.name === 'Grey wolf')!;
      expect((await api('patch', `encounters/${fightId}/combatants/${hound.id}`, { controllerUserId: playerId })).status).toBe(200);
      await made(`encounters/${fightId}/next-turn`, {});
      await quiet();
      expect(h.mock.received).toHaveLength(0);
      expect(await onTurn()).toBe('Grey wolf');
      // The next one is the AI's again.
      h.script({ text: 'The white wolf waits.' });
      await made(`encounters/${fightId}/next-turn`, {});
      await until(() => forCreatures() === 1);
    });

    it.each([
      ['a pause', () => api('post', `campaigns/${campaignId}/ai-dm/pause`, { paused: true }), () => api('post', `campaigns/${campaignId}/ai-dm/resume`, {})],
      ['a takeover', () => api('post', `campaigns/${campaignId}/ai-dm/grant-takeover`, {}), () => api('post', `campaigns/${campaignId}/ai-dm/handback`, {})],
      ['approval of every change', () => approveEverything(true), () => approveEverything(false)],
      ['the AI was off', () => api('put', `campaigns/${campaignId}/ai-dm`, { mode: 'off' }), () => approveEverything(false)],
    ])('plays the monster that is up after %s', async (_what, stop, goOn) => {
      expect((await stop()).status).toBeLessThan(300);
      await made(`encounters/${fightId}/next-turn`, {});
      await quiet();
      expect(h.mock.received).toHaveLength(0);
      h.script({ text: 'The grey wolf growls.' });
      expect((await goOn()).status).toBeLessThan(300);
      await until(() => forCreatures() === 1);
      await quiet();
      expect(h.mock.received).toHaveLength(1);
    });

    it('starts nothing in a fight that is in the trash', async () => {
      await api('post', `campaigns/${campaignId}/ai-dm/pause`, { paused: true });
      await made(`encounters/${fightId}/next-turn`, {});
      expect((await api('delete', `encounters/${fightId}`)).status).toBeLessThan(300);
      expect((await api('post', `campaigns/${campaignId}/ai-dm/resume`, {})).status).toBeLessThan(300);
      await quiet();
      expect(h.mock.received).toHaveLength(0);
    });

    it('leaves that creature to the player also when the older setting for monster turns is on, and cannot take it away', async () => {
      const seat = await h.configureSeat(campaignId, {
        mode: 'driver', approveChanges: false, tokenBudget: 5_000_000, proactiveSettings: { enabled: true, triggers: { npcTurn: true } },
      });
      expect(seat.status).toBe(200);
      const hound = (await fight()).combatants.find((c) => c.name === 'Grey wolf')!;
      await api('patch', `encounters/${fightId}/combatants/${hound.id}`, { controllerUserId: playerId });
      await made(`encounters/${fightId}/next-turn`, {});
      await quiet();
      expect(h.mock.received).toHaveLength(0);
      expect(await turn(call('update_combatant', { encounterId: fightId, combatantId: hound.id, controllerUserId: null }))).toEqual(['waiting']);
      expect((await api('get', `encounters/${fightId}`)).body.combatants).toContainEqual(
        expect.objectContaining({ id: hound.id, controllerUserId: playerId }),
      );
    });

    it('changes hit points, conditions and position at once, but asks before it wipes or shows a statblock', async () => {
      const wolf = (await fight()).combatants.find((c) => c.name === 'Grey wolf')!;
      const change = (patch: object) => call('update_combatant', { encounterId: fightId, combatantId: wolf.id, ...patch });
      const actions = [{ name: 'Bite', damage: '2d4', notes: 'weak to song' }];
      expect((await api('patch', `encounters/${fightId}/combatants/${wolf.id}`, { statblock: { actions } })).status).toBe(200);
      expect(await turn(change({ hpDelta: -3, addConditions: ['prone'], tokenX: 10, tokenY: 10 }))).toEqual(['done']);
      expect(
        await turn(change({ statblockRevealed: true }), change({ statblock: { actions: [] } }), change({ hpDelta: -1, name: 'x', hpMax: 1 })),
      ).toEqual(['waiting', 'waiting', 'waiting']);
      expect(JSON.stringify((await asPlayer(`encounters/${fightId}`)).body)).not.toContain('weak to song');
      expect(JSON.stringify((await fight()).combatants)).toContain('weak to song');
    });

    it('does not play on and on without a person, and says in the story that it waits', async () => {
      await api('delete', `encounters/${fightId}/combatants/${(await fight()).combatants.find((c) => c.name === 'White wolf')!.id}`);
      const past = () => [call('end_turn', { encounterId: fightId }), call('next_turn', { encounterId: fightId })];
      // The AI ends the turn of the wolf and then that of Mira as well, for ever.
      h.script(...Array.from({ length: 40 }, (_, i) => [{ text: '', toolCalls: past() }, { text: `They fight on, ${i}.` }]).flat());
      await made(`encounters/${fightId}/next-turn`, {});
      const lines = async () =>
        ((await api('get', `campaigns/${campaignId}/ai-dm/transcript?limit=100`)).body.items as Array<{ payload: { control?: string } }>)
          .filter((e) => e.payload.control === 'waits_for_players').length;
      await until(async () => (await lines()) === 1);
      await quiet();
      const asked = h.mock.received.length;
      expect(asked).toBe(2);
      expect(await lines()).toBe(1);
      // A person takes part, so it goes on.
      for (let i = 0; i < 2; i += 1) await made(`encounters/${fightId}/next-turn`, {});
      await until(() => h.mock.received.length > asked);
    });

    it('plays the monsters in every round when only the creature of a player is left', async () => {
      const { combatants } = await fight();
      const id = (name: string) => combatants.find((c) => c.name === name)!.id;
      await api('patch', `encounters/${fightId}/combatants/${id('Grey wolf')}`, { controllerUserId: playerId });
      expect((await api('patch', `encounters/${fightId}/combatants/${id('Mira')}`, { deathState: 'dead', hpSet: 0 })).status).toBe(200);
      h.script(...[1, 2, 3].flatMap((round) => [{ text: '', toolCalls: [call('end_turn', { encounterId: fightId })] }, { text: `The white wolf bites, ${round}.` }]));
      await made(`encounters/${fightId}/next-turn`, {});
      for (const round of [1, 2, 3]) {
        await until(async () => (await onTurn()) === 'Grey wolf');
        await made(`encounters/${fightId}/next-turn`, {});
        await until(() => h.mock.received.length === round * 2);
      }
    });

    describe('with a lair action', () => {
      const phase = async () => (await api('get', `encounters/${fightId}`)).body.turnPhase as string;
      const story = async () => (await api('get', `campaigns/${campaignId}/ai-dm/transcript?limit=100`)).body.items as Array<{ payload: { control?: string } }>;
      const waits = async () => (await story()).filter((e) => e.payload.control === 'waits_for_players').length;
      const forLair = () => h.mock.received.filter((r) => JSON.stringify(r.messages).includes('It is now the lair action')).length;
      const nextTurn = () => call('next_turn', { encounterId: fightId });
      const playerEndsTurn = () => request(h.server).post(`/api/v1/encounters/${fightId}/end-turn`).set('Cookie', playerCookie).send({});

      /** Mira acts at 30, then the lair at 20, then a dragon. */
      beforeEach(async () => {
        await made(`encounters/${fightId}/end`, {});
        const db = h.ctx.app.get<DrizzleDb>(DB);
        const at = new Date().toISOString();
        const slug = `lair-${campaignId}`;
        const [pack] = await db.insert(rulePacks).values({ slug, name: slug, installedAt: at }).returning();
        const dataJson = JSON.stringify({ hit_points: 60, lair_actions: [{ name: 'Rockfall', desc: 'Stones fall from the ceiling.' }] });
        const [dragon] = await db.insert(ruleEntries).values({ packId: pack.id, slug, name: 'Dragon', type: 'monster', dataJson, createdAt: at, updatedAt: at }).returning();
        fightId = (await made(`campaigns/${campaignId}/encounters`, { name: 'The den', hidden: false })).id;
        await made(`encounters/${fightId}/combatants`, { kind: 'monster', name: 'Dragon', hpMax: 60, ruleEntryId: dragon.id });
        for (const c of (await fight()).combatants) {
          await api('patch', `encounters/${fightId}/combatants/${c.id}`, { initiative: c.kind === 'character' ? 30 : 10 });
        }
        await made(`encounters/${fightId}/start`, {});
        expect(await onTurn()).toBe('Mira');
        h.resetMock();
      });

      it('plays the lair action in every round, and then the creature after it', async () => {
        for (const round of [1, 2]) {
          h.resetMock();
          h.script(
            { text: '', toolCalls: [nextTurn()] }, { text: `Stones fall, ${round}.` },
            { text: '', toolCalls: [call('end_turn', { encounterId: fightId })] }, { text: `The dragon roars, ${round}.` },
          );
          expect((await playerEndsTurn()).status).toBe(201);
          await until(async () => h.mock.received.length === 4 && (await phase()) === 'combatant' && (await onTurn()) === 'Mira');
          await quiet();
          expect(h.mock.received).toHaveLength(4);
          expect(forLair()).toBe(2);
          expect(forCreatures()).toBe(2);
          expect(told()).toContain('End it with next_turn');
        }
        expect(await waits()).toBe(0);
      });

      it('plays the lair action once, and then waits when no player can act any more', async () => {
        const mira = (await fight()).combatants.find((c) => c.kind === 'character')!;
        expect((await api('patch', `encounters/${fightId}/combatants/${mira.id}`, { deathState: 'dead', hpSet: 0 })).status).toBe(200);
        h.script(
          { text: '', toolCalls: [nextTurn()] }, { text: 'Stones fall.' },
          { text: '', toolCalls: [call('end_turn', { encounterId: fightId })] }, { text: 'The dragon roars.' },
        );
        await made(`encounters/${fightId}/next-turn`, {});
        await until(async () => (await waits()) === 1);
        await quiet();
        expect(h.mock.received).toHaveLength(4);
        expect([forLair(), forCreatures()]).toEqual([2, 2]);
        expect([await phase(), (await api('get', `encounters/${fightId}`)).body.round]).toEqual(['lair', 2]);
      });

      it('is asked once when it does not end the lair action, and says in the story that it waits', async () => {
        h.script({ text: 'Stones fall.' });
        expect((await playerEndsTurn()).status).toBe(201);
        await until(async () => (await waits()) === 1);
        await quiet();
        expect(h.mock.received).toHaveLength(1);
        expect(await phase()).toBe('lair');
        // A person writes, and the AI plays on.
        h.script({ text: '', toolCalls: [nextTurn()] }, { text: 'The dust settles.' }, { text: 'The dragon growls.' });
        await request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/message`).set('Cookie', playerCookie).send({ input: 'We run on.' });
        await until(() => forCreatures() === 1);
        expect(await onTurn()).toBe('Dragon');
      });

      it('says again that it waits when it does not end the lair action after a message either', async () => {
        h.script({ text: 'Stones fall.' }, { text: 'You run.' }, { text: 'More stones fall.' });
        expect((await playerEndsTurn()).status).toBe(201);
        await until(async () => (await waits()) === 1);
        await request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/message`).set('Cookie', playerCookie).send({ input: 'We run on.' });
        await until(async () => (await waits()) === 2);
        await quiet();
        expect(await waits()).toBe(2);
        expect(h.mock.received).toHaveLength(3);
        expect(await phase()).toBe('lair');
      });

      it('says nothing while AI is off on the whole server and a DM goes on by hand', async () => {
        expect((await api('patch', 'settings', { experimentalAiDm: false })).status).toBe(200);
        try {
          for (let i = 0; i < 6; i += 1) {
            await made(`encounters/${fightId}/next-turn`, {});
            await quiet();
          }
          expect((await story()).filter((e) => e.payload.control === 'waits_for_players')).toHaveLength(0);
          expect(h.mock.received).toHaveLength(0);
        } finally {
          await h.enableExperimental();
        }
      });

      it.each([
        ['a pause', () => api('post', `campaigns/${campaignId}/ai-dm/pause`, { paused: true }), () => api('post', `campaigns/${campaignId}/ai-dm/resume`, {})],
        ['a takeover', () => api('post', `campaigns/${campaignId}/ai-dm/grant-takeover`, {}), () => api('post', `campaigns/${campaignId}/ai-dm/handback`, {})],
        ['approval of every change', () => approveEverything(true), () => approveEverything(false)],
      ])('goes on with the lair action after %s', async (_what, stop, goOn) => {
        expect((await stop()).status).toBeLessThan(300);
        expect((await playerEndsTurn()).status).toBe(201);
        await quiet();
        expect(h.mock.received).toHaveLength(0);
        expect(await phase()).toBe('lair');
        h.script({ text: 'Stones fall.' });
        expect((await goOn()).status).toBeLessThan(300);
        await until(() => forLair() === 1);
        await quiet();
        expect(h.mock.received).toHaveLength(1);
      });

      it('starts nothing, but says that it waits, when somebody takes a turn back to the lair action', async () => {
        h.script({ text: '', toolCalls: [nextTurn()] }, { text: 'Stones fall.' }, { text: 'The dragon growls.' });
        expect((await playerEndsTurn()).status).toBe(201);
        await until(async () => (await waits()) === 1);
        expect((await api('post', `encounters/${fightId}/undo-turn`, {})).status).toBeLessThan(300);
        await until(async () => (await waits()) === 2);
        await quiet();
        expect(await phase()).toBe('lair');
        expect(h.mock.received).toHaveLength(3);
      });

      it('says that it waits when its token budget is used up', async () => {
        h.script({ text: 'The den is dark.' });
        expect((await h.sendMessage(campaignId, { input: 'We look around.' })).status).toBe(201);
        h.resetMock();
        expect((await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false, tokenBudget: 1 })).status).toBe(200);
        expect((await playerEndsTurn()).status).toBe(201);
        await until(async () => (await waits()) === 1);
        expect(h.mock.received).toHaveLength(0);
        expect(await phase()).toBe('lair');
        // A DM goes on by hand. The story does not say it again for every creature.
        for (let i = 0; i < 6; i += 1) {
          await made(`encounters/${fightId}/next-turn`, {});
          await quiet();
        }
        expect(await waits()).toBe(1);
      });
    });

    it('does not end a fight that a DM empties to put others in', async () => {
      h.script({ text: '', toolCalls: [call('end_encounter', { encounterId: fightId })] }, { text: 'It is over.' });
      for (const { id } of [...(await fight()).combatants].reverse()) expect((await api('delete', `encounters/${fightId}/combatants/${id}`)).status).toBeLessThan(300);
      await quiet();
      expect(h.mock.received).toHaveLength(0);
      expect((await fight()).status).toBe('running');
    });

    it('is asked what happens when nobody in the fight can act', async () => {
      for (const { id, kind } of (await fight()).combatants) {
        const down = kind === 'character' ? { deathState: 'stable', hpSet: 0 } : { hpSet: 0 };
        expect((await api('patch', `encounters/${fightId}/combatants/${id}`, down)).status).toBe(200);
      }
      h.script({ text: '', toolCalls: [call('end_encounter', { encounterId: fightId })] }, { text: 'The wolves are dead, and Mira sleeps.' });
      await made(`encounters/${fightId}/next-turn`, {});
      await until(async () => (await fight()).status === 'ended');
      await until(() => h.mock.received.length === 2);
      expect(told()).toContain('Nobody in the fight can act now');
    });

    it('starts nothing when somebody takes a turn back', async () => {
      h.script({ text: '', toolCalls: [call('end_turn', { encounterId: fightId })] }, { text: 'One.' }, { text: 'Two.' });
      await made(`encounters/${fightId}/next-turn`, {});
      await until(() => h.mock.received.length === 3);
      expect((await api('post', `encounters/${fightId}/undo-turn`, {})).status).toBeLessThan(300);
      await quiet();
      expect(h.mock.received).toHaveLength(3);
    });
  });
});
