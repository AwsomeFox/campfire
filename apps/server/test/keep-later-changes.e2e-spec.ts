import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';
import { ProposalRecordsService } from '../src/modules/proposals/proposal-records.service';

type Agent = ReturnType<typeof request.agent>;
type Json = Record<string, unknown>;
type Listed = { id: number; payload: Json; status: string; code?: string };

const PASSWORD = 'password123';
const SHEET = {
  skills: { Arcana: 'expert', Stealth: 'trained' },
  actions: [{ name: 'Longsword', damage: '1d8', notes: 'Hums near undead.' }, { name: 'Dagger', damage: '1d4' }],
  saveProficiencies: ['STR'],
  resistances: ['fire'],
  spellSlots: { '1': { max: 4, used: 3 } },
};

/** What somebody else saved must not vanish because an app or a player sent only a part, or something older. */
describe('what others saved stays (e2e)', () => {
  let ctx: TestAppContext;
  let dm: Agent;
  let owner: Agent;
  let other: Agent;
  let campaignId: number;
  let characterId: number;
  let ownerId: number;
  const clients: Client[] = [];
  let dmApp: Client;
  let ownerApp: Client;
  let otherApp: Client;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    const url = `http://127.0.0.1:${(ctx.app.getHttpServer().address() as { port: number }).port}`;
    dm = request.agent(url);
    await dm.post('/api/v1/auth/setup').send({ username: 'dm', password: PASSWORD });
    const person = async (username: string) => {
      const id = (await dm.post('/api/v1/users').send({ username, password: PASSWORD, serverRole: 'user' })).body.id as number;
      const agent = request.agent(url);
      await agent.post('/api/v1/auth/login').send({ username, password: PASSWORD });
      return { id, agent };
    };
    const app = async (agent: Agent, scope: string) => {
      const { token } = (await agent.post('/api/v1/tokens').send({ name: 'app', scope, writeScope: 'direct' })).body as { token: string };
      const client = new Client({ name: 'an-app', version: '0.0.1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      clients.push(client);
      return client;
    };
    const a = await person('owner');
    const b = await person('other');
    [ownerId, owner, other] = [a.id, a.agent, b.agent];
    campaignId = (await dm.post('/api/v1/campaigns').send({ name: 'Table' })).body.id;
    for (const { id } of [a, b]) await dm.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: id, role: 'player' });
    [dmApp, ownerApp, otherApp] = [await app(dm, 'dm'), await app(owner, 'player'), await app(other, 'player')];
  });
  afterAll(async () => {
    for (const client of clients) await client.close();
    await closeTestApp(ctx);
  });
  beforeEach(async () => {
    const res = await dm.post(`/api/v1/campaigns/${campaignId}/characters`).send({ name: 'Mira', ownerUserId: String(ownerId), hpMax: 20, hpCurrent: 20, ...SHEET });
    expect(res.status).toBe(201);
    characterId = res.body.id;
  });

  const tool = async (client: Client, name: string, args: Json) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ text: string }>)[0].text;
    return { isError: res.isError === true, text, body: JSON.parse(text) as Json };
  };
  const upsert = (client: Client, fields: Json) => tool(client, 'upsert_character', { campaignId, characterId, ...fields });
  const sheet = async () => (await dm.get(`/api/v1/characters/${characterId}`)).body as Json & typeof SHEET & { updatedAt: string };
  const approve = (id: number, body: Json = {}) => dm.post(`/api/v1/proposals/${id}/approve`).send(body);
  const listed = async (who: Agent, id: number) =>
    ((await who.get(`/api/v1/campaigns/${campaignId}/proposals`)).body as Listed[]).find((p) => p.id === id)!;

  describe('one entry of a sheet over MCP', () => {
    const ONE = {
      skills: { stealth: 'expert' },
      actions: [{ name: 'Dagger', damage: '1d4+3' }, { name: 'Bow', damage: '1d8' }],
      saveProficiencies: ['DEX'],
      spellSlots: { '2': { max: 2, used: 0 } },
    };
    const AFTER = {
      skills: { Arcana: 'expert', Stealth: 'expert' },
      actions: [
        expect.objectContaining(SHEET.actions[0]),
        expect.objectContaining({ name: 'Dagger', damage: '1d4+3' }),
        expect.objectContaining({ name: 'Bow' }),
      ],
      saveProficiencies: ['STR', 'DEX'],
      resistances: ['fire'],
      spellSlots: { '1': { max: 4, used: 3 }, '2': { max: 2, used: 0 } },
    };

    it.each([['a DM', () => dmApp], ['the player of the character', () => ownerApp]])('from %s keeps the others', async (_who, client) => {
      expect((await upsert(client(), ONE)).isError).toBe(false);
      expect(await sheet()).toMatchObject(AFTER);
    });

    it.each([['the player of the character', () => ownerApp], ['another player', () => otherApp], ['a DM', () => dmApp]])(
      'suggested by %s keeps the others once it is approved',
      async (_who, client) => {
        const { body } = await upsert(client(), { ...ONE, propose: true });
        expect((await approve((body.proposal as Listed).id)).status).toBe(201);
        expect(await sheet()).toMatchObject(AFTER);
      },
    );

    it('takes off what is named in remove, and nothing for an empty list', async () => {
      const remove = [{ field: 'skills', name: 'arcana' }, { field: 'actions', name: 'Dagger' }, { field: 'spellSlots', name: '1' }];
      expect((await upsert(ownerApp, { resistances: [], remove })).isError).toBe(false);
      expect(await sheet()).toMatchObject({ resistances: ['fire'], spellSlots: {}, actions: [expect.objectContaining({ name: 'Longsword' })] });
      expect((await sheet()).skills).toEqual({ Stealth: 'trained' });
    });

    it('saves a whole value as it was sent, in its order', async () => {
      const actions = [...SHEET.actions].reverse();
      expect((await upsert(dmApp, { actions, skills: { ...SHEET.skills, Arcana: 'trained' } })).isError).toBe(false);
      const now = await sheet();
      expect(now.actions.map((a) => a.name)).toEqual(['Dagger', 'Longsword']);
      expect(now.skills).toEqual({ Arcana: 'trained', Stealth: 'trained' });
    });

    it('still replaces the whole value over REST, as the sheet page does', async () => {
      expect((await owner.patch(`/api/v1/characters/${characterId}`).send({ skills: { Stealth: 'expert' } })).status).toBe(200);
      expect((await sheet()).skills).toEqual({ Stealth: 'expert' });
    });

    it('shows a player who may not read the sheet only what they sent, whatever becomes of it', async () => {
      const filed = (await upsert(otherApp, { skills: { Stealth: 'expert' }, propose: true })).body.proposal as Listed;
      const secrets = /Arcana|Longsword|undead/;
      expect(filed.payload).toEqual({ skills: { Stealth: 'expert' } });
      expect(JSON.stringify(filed)).not.toMatch(secrets);
      expect((await listed(dm, filed.id)).payload).toEqual({ skills: { Arcana: 'expert', Stealth: 'expert' } });

      // On the page they can only change what they see. That does not take off the rest either.
      const revised = await other.patch(`/api/v1/proposals/${filed.id}`).send({ payload: { skills: { Stealth: 'master' } } });
      expect(revised.body.payload).toEqual({ skills: { Stealth: 'master' } });
      expect((await listed(dm, filed.id)).payload).toEqual({ skills: { Arcana: 'expert', Stealth: 'master' } });

      expect((await approve(filed.id, { payload: { skills: { Arcana: 'expert', Stealth: 'expert' }, notes: 'The DM wrote this.' } })).status).toBe(201);
      expect((await listed(other, filed.id)).payload).toEqual({ skills: { Stealth: 'master' } });

      const refused = (await upsert(otherApp, { skills: { Stealth: 'trained' }, propose: true })).body.proposal as Listed;
      await dm.post(`/api/v1/proposals/${refused.id}/reject`).send({});
      expect(JSON.stringify(await listed(other, refused.id))).not.toMatch(secrets);
    });

    it('tells whoever suggested it what is to be taken off, and still takes it off after a revision', async () => {
      const remove = [{ field: 'skills', name: 'Arcana' }];
      const filed = (await upsert(otherApp, { remove, propose: true })).body.proposal as Listed;
      expect(filed.payload).toEqual({ remove });
      expect((await listed(other, filed.id)).payload).toEqual({ remove });
      expect((await listed(dm, filed.id)).payload).toEqual({ skills: { Stealth: 'trained' } });

      const revise = (await tool(otherApp, 'revise_proposal', { proposalId: filed.id, payload: { resistances: ['cold'] } })).body as Listed;
      expect(revise.payload).toEqual({ resistances: ['cold'], remove });
      expect((await other.patch(`/api/v1/proposals/${filed.id}`).send({ payload: revise.payload })).body).toMatchObject({ payload: revise.payload });
      // It cannot be changed this way, and that is said.
      expect((await other.patch(`/api/v1/proposals/${filed.id}`).send({ payload: { remove: [] } })).status).toBe(400);
      expect((await approve(filed.id)).status).toBe(201);
      expect(await sheet()).toMatchObject({ resistances: ['fire', 'cold'] });
      expect((await sheet()).skills).toEqual({ Stealth: 'trained' });
    });

    it('still takes it off when its owner changed the suggestion on the page before an app revises it', async () => {
      const remove = [{ field: 'skills', name: 'Arcana' }];
      const filed = (await upsert(ownerApp, { remove, propose: true })).body.proposal as Listed;
      const onPage = (payload: Json) => owner.patch(`/api/v1/proposals/${filed.id}`).send({ payload });
      const inApp = (payload: Json) => tool(ownerApp, 'revise_proposal', { proposalId: filed.id, payload });
      const waiting = async () => (await listed(dm, filed.id)).payload;
      expect((await onPage({ ...filed.payload, notes: 'n1' })).body.payload).toEqual({ skills: { Stealth: 'trained' }, notes: 'n1' });
      expect((await inApp({ skills: { Stealth: 'master' }, notes: 'n2' })).isError).toBe(false);
      expect(await waiting()).toEqual({ skills: { Stealth: 'master' }, notes: 'n2' });

      // What they take off there stays off too, and what they put back is no longer taken off.
      await onPage({ skills: { Arcana: 'expert' } });
      await inApp({ skills: { Medicine: 'trained' } });
      expect(await waiting()).toEqual({ skills: { Arcana: 'expert', Medicine: 'trained' } });
      await onPage({ notes: 'Only this.' });
      await inApp({ skills: { Medicine: 'trained' } });
      expect(await waiting()).toEqual({ skills: { ...SHEET.skills, Medicine: 'trained' } });
    });

    it('says when there is nothing to take off, but only to those who may read the sheet', async () => {
      const before = await sheet();
      const nope = { field: 'skills', name: 'Nope' };
      const wrongField = { field: 'actions', name: 'Arcana' };
      for (const [client, args] of [[ownerApp, {}], [dmApp, {}], [ownerApp, { propose: true }], [dmApp, { propose: true }]] as Array<[Client, Json]>) {
        for (const remove of [[nope], [{ field: 'skills', name: 'Arcana' }, wrongField]]) {
          const res = await upsert(client, { ...args, notes: 'Not saved.', remove });
          expect(res.isError).toBe(true);
          expect(res.text).toContain('is not on this sheet');
        }
      }
      expect(await sheet()).toEqual(before);
      // Another player cannot use it to find out what is on the sheet.
      const refused = await Promise.all([nope, { field: 'skills', name: 'Arcana' }].map((entry) => upsert(otherApp, { remove: [entry] })));
      expect(refused.map(({ body }) => (body.error as Json).status)).toEqual([403, 403]);
      expect((refused[0].body.error as Json).message).toEqual((refused[1].body.error as Json).message);

      const filed = (await upsert(otherApp, { remove: [nope, { field: 'skills', name: 'Arcana' }, wrongField], propose: true })).body.proposal as Listed;
      expect(filed).not.toHaveProperty('removeNotFound');
      expect(await listed(other, filed.id)).not.toHaveProperty('removeNotFound');
      expect(await listed(dm, filed.id)).toMatchObject({ payload: { skills: { Stealth: 'trained' } }, removeNotFound: [nope, wrongField] });
      expect((await approve(filed.id)).status).toBe(201);
      expect(await listed(dm, filed.id)).toMatchObject({ status: 'approved', removeNotFound: [nope, wrongField] });
      expect(await listed(other, filed.id)).not.toHaveProperty('removeNotFound');
    });

    it('takes nothing off a character that is only being made, and says so', async () => {
      const make = (args: Json) => tool(ownerApp, 'upsert_character', { campaignId, name: 'Nils', skills: { Arcana: 'trained' }, remove: [{ field: 'skills', name: 'Arcana' }], ...args });
      for (const args of [{}, { propose: true }]) expect((await make(args)).text).toContain('needs characterId');
    });

    it('finds an entry in other spelling of the same name', async () => {
      const actions = [{ name: '\u00c9p\u00e9e' }, { name: 'Bow' }];
      await owner.patch(`/api/v1/characters/${characterId}`).send({ skills: { 'Sleight of Hand': 'trained' }, actions });
      const remove = [{ field: 'skills', name: ' sleight  of HAND' }, { field: 'actions', name: 'e\u0301pe\u0301e' }];
      expect((await upsert(ownerApp, { remove })).isError).toBe(false);
      expect(await sheet()).toMatchObject({ skills: {}, actions: [expect.objectContaining({ name: 'Bow' })] });
      // Without its accents it is another name.
      expect((await upsert(ownerApp, { remove: [{ field: 'actions', name: 'B\u00f3w' }] })).text).toContain('is not on this sheet');
    });

    it.each([['directly', {}], ['as a suggestion', { propose: true }]])('gives no spent spell slot back when "used" is left out, %s', async (_how, args) => {
      const change = async (client: Client, spellSlots: Json, more: Json = {}) => {
        const { body, isError } = await upsert(client, { spellSlots, ...more, ...args });
        expect(isError).toBe(false);
        if ('propose' in args) expect((await approve((body.proposal as Listed).id)).status).toBe(201);
        return (await sheet()).spellSlots;
      };
      expect(await change(ownerApp, { 1: { max: 5 }, 2: { max: 2 } })).toEqual({ 1: { max: 5, used: 3 }, 2: { max: 2, used: 0 } });
      expect(await change(dmApp, { 1: { max: 2 } })).toEqual({ 1: { max: 2, used: 2 }, 2: { max: 2, used: 0 } });
      expect(await change(ownerApp, { 1: { max: 4 } }, { remove: [{ field: 'spellSlots', name: '1' }] })).toMatchObject({ 1: { max: 4, used: 2 } });
      expect(await change(ownerApp, { 1: { max: 4, used: 0 } })).toMatchObject({ 1: { max: 4, used: 0 } });
    });

    it('gives no spent spell slot back when the suggestion is revised', async () => {
      const filed = (await upsert(otherApp, { spellSlots: { 1: { max: 5 } }, propose: true })).body.proposal as Listed;
      expect(filed.payload).toEqual({ spellSlots: { 1: { max: 5 } } });
      const waiting = async () => (await listed(dm, filed.id)).payload;
      expect(await waiting()).toEqual({ spellSlots: { 1: { max: 5, used: 3 } } });
      const seen = await other.patch(`/api/v1/proposals/${filed.id}`).send({ payload: { spellSlots: { 1: { max: 6 } } } });
      expect(seen.body.payload).toEqual({ spellSlots: { 1: { max: 6 } } });
      expect(await waiting()).toEqual({ spellSlots: { 1: { max: 6, used: 3 } } });
      await tool(otherApp, 'revise_proposal', { proposalId: filed.id, payload: { spellSlots: { 1: { max: 7 } } } });
      expect(await waiting()).toEqual({ spellSlots: { 1: { max: 7, used: 3 } } });
      // Over REST a list is still taken as it is sent.
      expect((await owner.patch(`/api/v1/characters/${characterId}`).send({ spellSlots: { 1: { max: 5 } } })).status).toBe(200);
      expect((await sheet()).spellSlots).toEqual({ 1: { max: 5, used: 0 } });
    });

    it('keeps the others when an app revises its suggestion', async () => {
      const filed = (await owner.patch(`/api/v1/characters/${characterId}?proposed=true`).send({ skills: { ...SHEET.skills, Stealth: 'expert' } })).body.proposal as Listed;
      expect((await tool(ownerApp, 'revise_proposal', { proposalId: filed.id, payload: { skills: { Stealth: 'master' } } })).isError).toBe(false);
      expect((await approve(filed.id)).status).toBe(201);
      expect((await sheet()).skills).toEqual({ Arcana: 'expert', Stealth: 'master' });
      // Somebody who sees the whole value on the page can still take an entry out of it there.
      const whole = (await upsert(ownerApp, { skills: { Stealth: 'expert' }, propose: true })).body.proposal as Listed;
      expect((await owner.patch(`/api/v1/proposals/${whole.id}`).send({ payload: { skills: { Stealth: 'expert' } } })).status).toBe(200);
      expect((await listed(dm, whole.id)).payload).toEqual({ skills: { Stealth: 'expert' } });
    });
  });

  describe('a suggestion', () => {
    /** Path, what the player suggests, what the DM saves meanwhile, and the tool with its id argument. */
    const KINDS = {
      quests: { made: { title: 'The bell', body: 'Old text', hidden: false }, sent: { title: 'The Bell', body: 'Old text' }, meanwhile: { body: 'New text' }, tool: 'update_quest', id: 'questId' },
      npcs: { made: { name: 'Tom', body: 'Old text', hidden: false }, sent: { name: 'Old Tom', body: 'Old text' }, meanwhile: { body: 'New text' }, tool: 'upsert_npc', id: 'npcId' },
      locations: { made: { name: 'Ford', body: 'Old text', status: 'explored' }, sent: { name: 'The ford', body: 'Old text' }, meanwhile: { body: 'New text' }, tool: 'upsert_location', id: 'locationId' },
      sessions: { made: { title: 'One', recap: 'Old text' }, sent: { title: 'Session one', recap: 'Old text' }, meanwhile: { recap: 'New text' }, tool: 'update_session', id: 'sessionId' },
      characters: { made: { name: 'Bram', skills: { Arcana: 'trained' } }, sent: { skills: { Arcana: 'trained' }, notes: 'Tall.' }, meanwhile: { skills: { Arcana: 'expert' } }, tool: 'upsert_character', id: 'characterId' },
    };
    const kinds = Object.entries(KINDS) as Array<[keyof typeof KINDS, (typeof KINDS)['quests']]>;
    const create = async (kind: string, body: Json) => {
      const res = await dm.post(`/api/v1/campaigns/${campaignId}/${kind}`).send(body);
      expect(res.status).toBe(201);
      return res.body as { id: number; updatedAt: string };
    };

    it.each(kinds)('%s: is refused when its author read an older version', async (kind, { made, sent, meanwhile, tool: name, id }) => {
      const read = await create(kind, made);
      expect((await dm.patch(`/api/v1/${kind}/${read.id}`).send(meanwhile)).status).toBe(200);
      const sentLate = { ...sent, expectedUpdatedAt: read.updatedAt };
      const res = await other.patch(`/api/v1/${kind}/${read.id}?proposed=true`).send(sentLate);
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 409, code: 'STALE_WRITE' });
      expect(res.text).not.toContain('text');
      const ids = ['upsert_npc', 'upsert_location', 'upsert_character'].includes(name) ? { campaignId } : {};
      const viaTool = await tool(otherApp, name, { ...ids, [id]: read.id, ...sentLate, propose: true });
      expect(viaTool.text).toContain('STALE_WRITE');

      const { updatedAt } = (await dm.get(`/api/v1/${kind}/${read.id}`)).body as { updatedAt: string };
      expect((await other.patch(`/api/v1/${kind}/${read.id}?proposed=true`).send({ ...sent, expectedUpdatedAt: updatedAt })).status).toBe(202);
    });

    it.each(kinds)('%s: changes nothing when somebody saves while the DM approves it', async (kind, { made, sent, meanwhile }) => {
      const { id } = await create(kind, made);
      const filed = (await other.patch(`/api/v1/${kind}/${id}?proposed=true`).send(sent)).body.proposal as Listed;
      const records = ctx.app.get(ProposalRecordsService);
      const claim = records.markResolved.bind(records);
      const spy = jest.spyOn(records, 'markResolved').mockImplementationOnce(async (...args) => {
        expect((await dm.patch(`/api/v1/${kind}/${id}`).send(meanwhile)).status).toBe(200);
        return claim(...args);
      });
      const res = await approve(filed.id);
      spy.mockRestore();
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 409, code: 'STALE_PROPOSAL_TARGET' });
      expect(res.body.diff.current).toMatchObject(meanwhile);
      expect((await dm.get(`/api/v1/${kind}/${id}`)).body).toMatchObject(meanwhile);
      expect((await listed(dm, filed.id)).status).toBe('pending');
    });
  });

  it.each([['with', true], ['without', false]])('homebrew saved while the DM approves a suggestion %s a version stays', async (_how, versioned) => {
    const path = `/api/v1/campaigns/${campaignId}/homebrew`;
    const made = await dm.post(path).send({ slug: `brew-${versioned}`, name: 'Brew', type: 'other', body: 'Old text' });
    expect(made.status).toBe(201);
    const entry = `${path}/${made.body.id}`;
    const filed = await other.patch(`${entry}?proposed=true`).send({ body: 'Player text', ...(versioned ? { expectedUpdatedAt: made.body.updatedAt } : {}) });
    const records = ctx.app.get(ProposalRecordsService);
    const claim = records.markResolved.bind(records);
    const spy = jest.spyOn(records, 'markResolved').mockImplementationOnce(async (...args) => {
      expect((await dm.patch(entry).send({ body: 'DM text' })).status).toBe(200);
      return claim(...args);
    });
    const res = await approve(filed.body.id);
    spy.mockRestore();
    expect({ status: res.status, code: res.body.code }).toEqual({ status: 409, code: 'STALE_PROPOSAL_TARGET' });
    expect(res.body.diff.current).toMatchObject({ body: 'DM text' });
    expect((await dm.get(entry)).body).toMatchObject({ body: 'DM text' });
    expect((await listed(dm, filed.body.id)).status).toBe('pending');
  });

  it('a tool that finds an NPC, place or faction by its name checks the version too', async () => {
    for (const [name, kind] of [['upsert_npc', 'npcs'], ['upsert_location', 'locations'], ['upsert_faction', 'factions']]) {
      const args = { campaignId, name: `By name ${name}`, body: 'Old text' };
      const read = (await tool(dmApp, name, args)).body as { id: number; updatedAt: string };
      await dm.patch(`/api/v1/${kind}/${read.id}`).send({ body: 'New text' });
      expect((await tool(dmApp, name, { ...args, expectedUpdatedAt: read.updatedAt })).text).toContain('STALE_WRITE');
    }
  });
});
