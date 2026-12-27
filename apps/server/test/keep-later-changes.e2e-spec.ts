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

  it('a tool that finds an NPC, place or faction by its name checks the version too', async () => {
    for (const [name, kind] of [['upsert_npc', 'npcs'], ['upsert_location', 'locations'], ['upsert_faction', 'factions']]) {
      const args = { campaignId, name: `By name ${name}`, body: 'Old text' };
      const read = (await tool(dmApp, name, args)).body as { id: number; updatedAt: string };
      await dm.patch(`/api/v1/${kind}/${read.id}`).send({ body: 'New text' });
      expect((await tool(dmApp, name, { ...args, expectedUpdatedAt: read.updatedAt })).text).toContain('STALE_WRITE');
    }
  });
});
