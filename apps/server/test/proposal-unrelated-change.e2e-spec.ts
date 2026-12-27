import request from 'supertest';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';
import { McpToolsService } from '../src/modules/mcp/mcp-tools';
import { ProposalRecordsService } from '../src/modules/proposals/proposal-records.service';

type Json = Record<string, unknown>;
type Listed = { id: number; payload: Json; status: string; updatedAt: string };

const SHEET = {
  name: 'Mira', hpMax: 20, hpCurrent: 20, level: 4, xp: 100, notes: 'Tall.',
  skills: { Arcana: 'expert', Stealth: 'trained' },
  actions: [{ name: 'Longsword', damage: '1d8' }, { name: 'Dagger', damage: '1d4' }],
  resistances: ['fire'],
  stats: { STR: 8, DEX: 14 },
  spellSlots: { '1': { max: 4, used: 0 } },
  resources: { ki: { max: 4, used: 0, name: 'Ki' }, rage: { max: 2, used: 0, name: 'Rage' } },
};

/** A waiting suggestion says what it changes. Whatever else happens to the same thing must not outdate it. */
describe('a suggestion and what changed since (e2e)', () => {
  let h: AiEvalHarness;
  let campaignId: number;
  beforeAll(async () => {
    h = await createAiEvalHarness({ model: 'm' });
    await h.enableExperimental();
    campaignId = await h.createCampaign('Table');
  });
  afterAll(() => h.close());

  const api = (method: 'get' | 'post' | 'patch' | 'delete', url: string, body: object = {}, as = dm) =>
    request(h.server)[method](`/api/v1/${url}`).set(as).send(method === 'get' ? undefined : body);
  const ok = async (...args: Parameters<typeof api>) => {
    const res = await api(...args);
    if (res.status >= 300) throw new Error(`${args[0]} ${args[1]}: ${res.status} ${res.text}`);
    return res.body;
  };
  const make = async (kind: string, body: Json, campaign = campaignId): Promise<number> => (await ok('post', `campaigns/${campaign}/${kind}`, body)).id;
  const DM_USER = { id: 'dev:ai-eval-dm', name: 'dm', serverRole: 'user' as const };
  const suggest = async (kind: string, id: number, body: Json, as = player): Promise<Listed> => {
    if (kind !== 'timeline') return (await ok('patch', `${kind}/${id}?proposed=true`, body, as)).proposal;
    // Only a draft of the AI for the DM suggests a change of one of these.
    return (await h.ctx.app.get(ProposalRecordsService).create(campaignId, 'timeline_event', id, 'update', body, DM_USER, 'dm')) as unknown as Listed;
  };
  const approve = (id: number, body: Json = {}) => api('post', `proposals/${id}/approve`, body);
  const listed = async (status = 'pending', campaign = campaignId): Promise<Listed[]> => ok('get', `campaigns/${campaign}/proposals?status=${status}`);
  const answer = (res: request.Response) => ({ status: res.status, code: res.body.code, changed: res.body.changed });
  const REFUSED = { status: 409, code: 'STALE_PROPOSAL_TARGET' };

  describe('while a DM approves every change of the AI that runs the game', () => {
    /** The tool, its arguments, what somebody does meanwhile, and what is there in the end. */
    const CALLS: Array<[string, 'characters' | 'npcs' | 'locations' | 'quests', Json, Json, Json]> = [
      ['update_character_hp', 'characters', { delta: -7 }, { notes: 'Wet.' }, { hpCurrent: 13, notes: 'Wet.' }],
      ['set_character_conditions', 'characters', { add: ['prone'] }, { hpCurrent: 19 }, { hpCurrent: 19, conditions: ['prone'] }],
      ['upsert_character', 'characters', { notes: 'Wet.' }, { hpCurrent: 19 }, { hpCurrent: 19, notes: 'Wet.' }],
      ['upsert_character', 'characters', { conditions: ['prone'] }, { conditions: ['poisoned'] }, { conditions: ['poisoned', 'prone'] }],
      ['set_npc_disposition', 'npcs', { disposition: 'hostile' }, { role: 'Miller' }, { disposition: 'hostile', role: 'Miller' }],
      ['upsert_npc', 'npcs', { body: 'Draws a knife.' }, { role: 'Miller' }, { body: 'Draws a knife.', role: 'Miller' }],
      ['set_location_discovery', 'locations', { status: 'current' }, { body: 'Burnt.' }, { status: 'current', body: 'Burnt.' }],
      ['upsert_location', 'locations', { body: 'Burnt.' }, { kind: 'mill' }, { body: 'Burnt.', kind: 'mill' }],
      ['set_quest_status', 'quests', { status: 'completed' }, { reward: '9 gp' }, { status: 'completed', reward: '9 gp' }],
      ['update_quest', 'quests', { body: 'Done.' }, { reward: '9 gp' }, { body: 'Done.', reward: '9 gp' }],
    ];
    const MADE = { characters: SHEET, npcs: { name: 'Ada', hidden: false }, locations: { name: 'Mill', status: 'explored' }, quests: { title: 'The bell', status: 'active', hidden: false } };
    const ID = { characters: 'characterId', npcs: 'npcId', locations: 'locationId', quests: 'questId' };

    it.each(CALLS)('%s (%s, %j) is made after an unrelated change %j', async (name, kind, args, meanwhile, after) => {
      const table = await h.createCampaign('Driver');
      expect((await h.configureSeat(table, { mode: 'driver', approveChanges: true, tokenBudget: 1_000_000 })).status).toBe(200);
      const id = await make(kind, MADE[kind], table);
      const named = name.startsWith('upsert') ? { campaignId: table, name: MADE[kind as 'npcs'].name } : {};
      h.resetMock();
      h.script({ text: '', toolCalls: [{ id: 'a', name, arguments: { ...named, [ID[kind]]: id, ...args } }] }, { text: 'So it is.' });
      expect((await h.sendMessage(table, { input: 'Go.' }, player)).status).toBe(201);
      await ok('patch', `${kind}/${id}`, meanwhile);
      const calls = (await ok('get', `campaigns/${table}/ai-dm/tool-confirmations`)) as Array<{ id: string }>;
      const suggested = await listed('pending', table);
      expect(calls.length + suggested.length).toBe(1);
      if (calls.length) {
        expect(await ok('post', `campaigns/${table}/ai-dm/tool-confirmations`, { action: 'approve', confirmationIds: [calls[0].id] })).toMatchObject({ failed: null });
      } else {
        const { results } = await ok('post', 'proposals/batch/approve', { ids: [suggested[0].id], expectedUpdatedAt: { [suggested[0].id]: suggested[0].updatedAt } });
        expect(results).toMatchObject([{ ok: true }]);
      }
      expect(await ok('get', `${kind}/${id}`)).toMatchObject(after);
    });
  });

  /** What is there, what a player suggests with the whole form, what the DM saves meanwhile, and the same field. */
  const KINDS: Record<string, { made: Json; sent: Json; meanwhile: Json; same: Json; field: string }> = {
    quests: { made: { title: 'The bell', body: 'Old', reward: '1 gp', hidden: false }, sent: { title: 'The Bell', body: 'Old', reward: '1 gp' }, meanwhile: { body: 'New', reward: '2 gp' }, same: { title: 'A bell' }, field: 'title' },
    npcs: { made: { name: 'Tom', body: 'Old', hidden: false }, sent: { name: 'Old Tom', body: 'Old' }, meanwhile: { body: 'New' }, same: { name: 'Tim' }, field: 'name' },
    locations: { made: { name: 'Ford', body: 'Old', status: 'explored' }, sent: { name: 'The ford', body: 'Old' }, meanwhile: { body: 'New' }, same: { name: 'Fort' }, field: 'name' },
    sessions: { made: { title: 'One', recap: 'Old' }, sent: { title: 'Session one', recap: 'Old' }, meanwhile: { recap: 'New' }, same: { title: 'First' }, field: 'title' },
    characters: { made: SHEET, sent: { notes: 'Short.', hpCurrent: 20 }, meanwhile: { hpCurrent: 19 }, same: { notes: 'Taller.' }, field: 'notes' },
    timeline: { made: { title: 'War', body: 'Old', hidden: false }, sent: { title: 'The war', body: 'Old' }, meanwhile: { body: 'New' }, same: { title: 'A war' }, field: 'title' },
  };
  const kinds = Object.entries(KINDS);

  it.each(kinds)('%s: the rest keeps its newest state', async (kind, { made, sent, meanwhile, field }) => {
    const id = await make(kind, made);
    const filed = await suggest(kind, id, sent);
    await ok('patch', `${kind}/${id}`, meanwhile);
    expect((await approve(filed.id, { expectedUpdatedAt: filed.updatedAt })).status).toBe(201);
    expect(await ok('get', `${kind}/${id}`)).toMatchObject({ [field]: sent[field], ...meanwhile });
  });

  it.each(kinds)('%s: the same field stays refused, and is named', async (kind, { made, sent, same, field }) => {
    const id = await make(kind, made);
    const filed = await suggest(kind, id, sent);
    await ok('patch', `${kind}/${id}`, same);
    const res = await approve(filed.id);
    expect(answer(res)).toEqual({ ...REFUSED, changed: [field] });
    expect(res.body.message).toContain(field);
    expect(res.body.diff.current).toMatchObject(same);
    expect(await ok('get', `${kind}/${id}`)).toMatchObject(same);
    // Taking that change back is as good as none.
    await ok('patch', `${kind}/${id}`, { [field]: made[field] });
    expect((await approve(filed.id)).status).toBe(201);
    expect(await ok('get', `${kind}/${id}`)).toMatchObject({ [field]: sent[field] });
  });

  describe('a character sheet', () => {
    let id: number;
    beforeEach(async () => {
      id = await make('characters', SHEET);
    });
    const sheet = async () => (await ok('get', `characters/${id}`)) as Json & typeof SHEET;
    const change = (body: Json) => ok('patch', `characters/${id}`, body);

    it('entry by entry: another entry keeps its newest state, in every list', async () => {
      const { id: one } = await suggest('characters', id, {
        skills: { Arcana: 'expert', Stealth: 'expert' },
        actions: [SHEET.actions[0], { name: 'Dagger', damage: '1d4+3' }, { name: 'Bow', damage: '1d8' }],
        resistances: [],
        stats: { DEX: 16 },
        spellSlots: { '1': { max: 4, used: 0 }, '2': { max: 2, used: 0 } },
        resources: { ki: { max: 5, used: 0 } },
        conditions: ['prone'],
      });
      await change({
        skills: { Arcana: 'master', Stealth: 'trained', Nature: 'trained' },
        actions: [{ name: 'Longsword', damage: '2d8' }, SHEET.actions[1]],
        resistances: ['fire', 'cold'],
        stats: { STR: 10 },
        spellSlots: { '1': { max: 4, used: 2 } },
        resources: { rage: { max: 2, used: 1, name: 'Rage' } },
        conditions: ['poisoned'],
        hpCurrent: 3,
      });
      expect((await approve(one)).status).toBe(201);
      const now = await sheet();
      expect(now).toMatchObject({
        skills: { Arcana: 'master', Stealth: 'expert', Nature: 'trained' },
        resistances: ['cold'],
        stats: { STR: 10, DEX: 16 },
        spellSlots: { '1': { max: 4, used: 2 }, '2': { max: 2, used: 0 } },
        resources: { ki: { max: 5, used: 0, name: 'Ki' }, rage: { max: 2, used: 1, name: 'Rage' } },
        conditions: ['poisoned', 'prone'],
        hpCurrent: 3,
        notes: 'Tall.',
      });
      expect(now.actions.map(({ name, damage }) => [name, damage])).toEqual([['Longsword', '2d8'], ['Dagger', '1d4+3'], ['Bow', '1d8']]);
    });

    it('the same entry stays refused, and only that one is named', async () => {
      const { id: one } = await suggest('characters', id, { skills: { Stealth: 'expert' }, notes: 'Short.' });
      await change({ skills: { Arcana: 'master', Stealth: 'trained' } });
      expect(answer(await approve(one))).toEqual({ ...REFUSED, changed: ['skills: Arcana'] });
      expect(await sheet()).toMatchObject({ skills: { Arcana: 'master', Stealth: 'trained' }, notes: 'Tall.' });
    });

    it.each<[string, Json, Json, string[]]>([
      ['the level, after an award of XP', { level: 5 }, { xp: 200 }, ['xp']],
      ['the maximum, after a hit', { hpMax: 15 }, { hpCurrent: 18 }, ['hpCurrent']],
      ['hit points, after a new maximum', { hpCurrent: 19 }, { hpMax: 22 }, ['hpMax']],
      ['the status, after a death', { status: 'retired' }, { hpCurrent: 0, deathState: 'dead' }, ['status']],
      ['notes, after the sheet was given to somebody else', { notes: 'Mine.' }, { ownerUserId: 'dev:somebody' }, ['ownerUserId']],
    ])('refused: %s', async (_what, sent, meanwhile, changed) => {
      const { id: one } = await suggest('characters', id, sent);
      await change(meanwhile);
      expect(answer(await approve(one))).toEqual({ ...REFUSED, changed });
      expect(await sheet()).toMatchObject(meanwhile);
    });

    it('a condition whose level was changed counts as changed', async () => {
      await change({ conditions: ['Exhaustion'] });
      const { id: one } = await suggest('characters', id, { conditions: [] });
      await ok('post', `characters/${id}/conditions/level`, { name: 'Exhaustion', delta: 1 });
      expect(answer(await approve(one))).toEqual({ ...REFUSED, changed: ['conditions: Exhaustion'] });
      // Beside another one it keeps that level.
      const { id: two } = await suggest('characters', id, { conditions: ['Exhaustion', 'prone'] });
      await ok('post', `characters/${id}/conditions/level`, { name: 'Exhaustion', delta: 1 });
      const now = () => h.ctx.app.get(ProposalRecordsService).getCurrentAuthorizedSnapshot(campaignId, 'character', id, 'dm');
      const exhaustion = async () => ((await now())!.conditionInstances as Json[]).find((c) => c.name === 'Exhaustion');
      const before = await exhaustion();
      expect((await approve(two)).status).toBe(201);
      expect(await exhaustion()).toEqual(before);
      expect((await sheet() as Json).conditions).toEqual(['Exhaustion', 'prone']);
    });

    it('several suggestions for one sheet: in one batch or one by one, over REST or MCP', async () => {
      const filed = [
        await suggest('characters', id, { notes: 'Short.' }),
        await suggest('characters', id, { skills: { ...SHEET.skills, Stealth: 'expert' } }),
        await suggest('characters', id, { skills: { Arcana: 'master', Stealth: 'trained' } }),
        await suggest('characters', id, { notes: 'Wide.' }),
      ];
      const ids = filed.map((p) => p.id);
      const { results } = await ok('post', 'proposals/batch/approve', { ids: ids.slice(0, 2), expectedUpdatedAt: Object.fromEntries(filed.map((p) => [p.id, p.updatedAt])) });
      expect(results).toMatchObject([{ ok: true }, { ok: true }]);
      const tools = h.ctx.app.get(McpToolsService).buildToolset({ id: 'dev:mcp-dm', name: 'mcp-dm', serverRole: 'user', devRole: 'dm' });
      expect((await tools.call('approve_proposal', { proposalId: ids[2] })).isError).toBe(false);
      const refused = await tools.call('approve_proposal', { proposalId: ids[3] });
      expect(refused).toMatchObject({ isError: true, text: expect.stringMatching(/STALE_PROPOSAL_TARGET.*notes/) });
      const batch = JSON.parse((await tools.call('batch_approve_proposals', { ids: [ids[3]] })).text);
      expect(batch.results).toMatchObject([{ ok: false, ...REFUSED, changed: ['notes'] }]);
      expect(await sheet()).toMatchObject({ notes: 'Short.', skills: { Arcana: 'master', Stealth: 'expert' } });
    });

    it('what somebody did already is no reason to refuse, and is not done twice', async () => {
      const { id: one } = await suggest('characters', id, { conditions: ['prone'], notes: 'Short.' });
      await change({ conditions: ['prone'], hpCurrent: 5 });
      expect((await approve(one)).status).toBe(201);
      expect(await sheet()).toMatchObject({ conditions: ['prone'], notes: 'Short.', hpCurrent: 5 });
      // Nor when there is nothing left to do.
      const { id: two } = await suggest('characters', id, { notes: 'Wide.' });
      await change({ notes: 'Wide.' });
      expect((await approve(two)).status).toBe(201);
    });

    it('two changes that take the same number to the same value: the second is refused, in a batch or after a save by hand', async () => {
      const hit = { hpCurrent: 13, xp: 200, spellSlots: { '1': { max: 4, used: 1 } }, resources: { ki: { max: 4, used: 1 } } };
      const changed = ['xp', 'hpCurrent', 'spellSlots: 1', 'resources: ki'];
      const ids = [(await suggest('characters', id, hit)).id, (await suggest('characters', id, hit)).id];
      const { results } = await ok('post', 'proposals/batch/approve', { ids });
      expect(results).toMatchObject([{ ok: true }, { ok: false, ...REFUSED, changed }]);
      const now = await sheet();
      const { id: one } = await suggest('characters', id, { hpCurrent: 6 });
      await change({ hpCurrent: 6 });
      expect(answer(await approve(one))).toEqual({ ...REFUSED, changed: ['hpCurrent'] });
      expect(await sheet()).toMatchObject({ xp: 200, spellSlots: now.spellSlots, resources: now.resources, hpCurrent: 6 });
    });

    it.each<[string, Json[]]>([
      ['has another name now', [{ name: 'Sunblade', damage: '1d8' }, SHEET.actions[1]]],
      ['is gone', [SHEET.actions[1]]],
    ])('a new name for an attack is refused when that attack %s', async (_what, actions) => {
      const { id: one } = await suggest('characters', id, { actions: [{ name: 'Longsword +1', damage: '1d8' }, SHEET.actions[1]] });
      await change({ actions });
      expect(answer(await approve(one))).toEqual({ ...REFUSED, changed: ['actions: Longsword'] });
      expect((await sheet()).actions.map(({ name }) => name)).toEqual(actions.map(({ name }) => name));
    });

    it('what the DM types counts, also where it is how it was before', async () => {
      const { id: one } = await suggest('characters', id, { notes: 'Short.', background: 'Sailor' });
      await change({ notes: 'Wide.' });
      expect(answer(await approve(one, { payload: { notes: 'Tall.', background: 'Sailor' } }))).toEqual({ ...REFUSED, changed: ['notes'] });
      // Without it nothing stands in the way.
      expect((await approve(one, { payload: { background: 'Smith' } })).status).toBe(201);
      expect(await sheet()).toMatchObject({ notes: 'Wide.', background: 'Smith' });
    });

    it('so does an ability or a resource that the DM adds, and one that the DM takes out does not', async () => {
      const { id: one } = await suggest('characters', id, { stats: { DEX: 16 } });
      const { id: two } = await suggest('characters', id, { stats: { DEX: 16, STR: 12 } });
      await change({ stats: { STR: 10 }, resources: { rage: { max: 2, used: 2 } } });
      const typed = { stats: { DEX: 16, STR: 8 }, resources: { rage: { max: 2, used: 0 } } };
      expect(answer(await approve(one, { payload: typed }))).toEqual({ ...REFUSED, changed: ['stats: STR', 'resources: rage'] });
      expect(await sheet()).toMatchObject({ stats: { STR: 10, DEX: 14 } });
      expect((await approve(two, { payload: { stats: { DEX: 16 } } })).status).toBe(201);
      expect(await sheet()).toMatchObject({ stats: { STR: 10, DEX: 16 }, resources: { rage: { max: 2, used: 2 } } });
    });

    it('a save during the approval is not overwritten, and the suggestion can be approved after it', async () => {
      const { id: one } = await suggest('characters', id, { notes: 'Short.' });
      await change({ hpCurrent: 19 });
      const records = h.ctx.app.get(ProposalRecordsService);
      const claim = records.markResolved.bind(records);
      const spy = jest.spyOn(records, 'markResolved').mockImplementationOnce(async (...args) => {
        await change({ hpCurrent: 18 });
        return claim(...args);
      });
      expect(answer(await approve(one))).toEqual({ ...REFUSED, changed: undefined });
      spy.mockRestore();
      expect(await sheet()).toMatchObject({ hpCurrent: 18, notes: 'Tall.' });
      expect((await approve(one)).status).toBe(201);
      expect(await sheet()).toMatchObject({ hpCurrent: 18, notes: 'Short.' });
    });

    it('tells whoever suggested it nothing about what changed since', async () => {
      const { id: one } = await suggest('characters', id, { skills: { ...SHEET.skills, Stealth: 'expert' } });
      const mine = async () => ((await ok('get', `campaigns/${campaignId}/proposals`, {}, player)) as Listed[]).find((p) => p.id === one);
      const before = await mine();
      await change({ skills: { ...SHEET.skills, Nature: 'master' }, dmSecret: 'Cursed.' });
      expect(await mine()).toEqual(before);
      expect((await approve(one)).status).toBe(201);
      expect(JSON.stringify(await mine())).not.toMatch(/Nature|Cursed/);
    });
  });

  it.each<[string, string, Json, Json, string]>([
    ['a quest', 'quests', { title: 'The bell', hidden: false }, { hidden: true }, 'hidden'],
    ['an NPC', 'npcs', { name: 'Tom', hidden: false }, { hidden: true }, 'hidden'],
    ['a place', 'locations', { name: 'Ford', status: 'explored' }, { status: 'unexplored' }, 'status'],
  ])('%s that was hidden since stays refused', async (_what, kind, made, hide, changed) => {
    const id = await make(kind, made);
    const { id: one } = await suggest(kind, id, { body: 'Seen.' });
    await ok('patch', `${kind}/${id}`, hide);
    expect(answer(await approve(one))).toEqual({ ...REFUSED, changed: [changed] });
  });

  it('nothing is written to the trash or to an archived campaign, and a deletion is refused after any change', async () => {
    const id = await make('quests', { title: 'The bell', hidden: false });
    const { id: one } = await suggest('quests', id, { reward: '1 gp' });
    const gone = (await ok('delete', `quests/${id}?proposed=true`, {}, player)).proposal.id;
    await ok('patch', `quests/${id}`, { body: 'New.' });
    expect(answer(await approve(gone))).toEqual({ ...REFUSED, changed: undefined });
    await ok('patch', `campaigns/${campaignId}`, { status: 'paused' });
    expect((await approve(one)).status).toBe(403);
    await ok('patch', `campaigns/${campaignId}`, { status: 'active' });
    await ok('delete', `quests/${id}`);
    expect((await approve(one)).status).toBe(404);
  });

  it('a row from before that does not say how the field was stays refused', async () => {
    const id = await make('quests', { title: 'The bell', hidden: false });
    const { reward: _reward, ...old } = await ok('get', `quests/${id}`);
    const filed = await h.ctx.app.get(ProposalRecordsService).create(campaignId, 'quest', id, 'update', { reward: '1 gp' }, DM_USER, 'dm', undefined, old);
    expect(answer(await approve(filed.id))).toEqual({ ...REFUSED, changed: ['reward'] });
  });
});
