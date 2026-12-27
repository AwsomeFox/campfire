import request from 'supertest';
import type { CheckRequest, Note, NoteListPage, Proposal, SearchResult } from '@campfire/schema';
import { McpToolsService, type DriverToolset } from '../src/modules/mcp/mcp-tools';
import type { PaginatedNotifications } from '../src/modules/notifications/notifications.service';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

type Role = 'dm' | 'player' | 'viewer';
type Method = 'get' | 'post' | 'patch' | 'delete';
type Answer = { status: number; text: string };
type Kind = 'quest' | 'npc' | 'faction' | 'location' | 'encounter';
type Links = Record<string, number | null>;

const PASSWORD = 'hidden-things-password-1';
const MISSING = 987654;
const KINDS: Record<Kind, { path: string; name: string }> = {
  quest: { path: 'quests', name: 'title' },
  npc: { path: 'npcs', name: 'name' },
  faction: { path: 'factions', name: 'name' },
  location: { path: 'locations', name: 'name' },
  encounter: { path: 'encounters', name: 'name' },
};
const kinds = Object.keys(KINDS) as Kind[];

/** Whoever may not see a thing learns neither its name nor its number, however they point to it. */
describe('hidden things reached by type and number (e2e, REST + MCP)', () => {
  let ctx: TestAppContext;
  const tokens = {} as Record<Role, string>;
  const userIds = {} as Record<Role, number>;
  const toolsets = {} as Record<Role, DriverToolset>;
  let campaignId: number;
  let hero: number;
  /** A fight in another campaign of the same DM. */
  let foreignFight: number;
  /** One thing of each kind that players never saw. */
  const secret = {} as Record<Kind, number>;

  const send = async (role: Role, method: Method, path: string, body?: object): Promise<Answer> => {
    const res = await request(ctx.app.getHttpServer())[method](`/api/v1${path}`).set('Authorization', `Bearer ${tokens[role]}`).send(body);
    return { status: res.status, text: res.text ?? '' };
  };
  const rest = async <T = { id: number }>(role: Role, method: Method, path: string, body?: object): Promise<T> => {
    const { status, text } = await send(role, method, path, body);
    if (status >= 300) throw new Error(`${status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  };
  const call = async (role: Role, name: string, args: object): Promise<Answer> => {
    const { text, isError } = await toolsets[role].call(name, { ...args });
    return { status: isError ? (JSON.parse(text) as { error: { status: number } }).error.status : 200, text };
  };
  const mcp = async <T>(role: Role, name: string, args: object): Promise<T> => {
    const { status, text } = await call(role, name, args);
    if (status !== 200) throw new Error(text);
    return JSON.parse(text) as T;
  };
  const inCampaign = (path: string) => `/campaigns/${campaignId}/${path}`;
  const make = async (kind: Kind, name: string, hidden: boolean, more: object = {}): Promise<number> => {
    const secrecy = kind === 'location' ? { status: hidden ? 'unexplored' : 'explored' } : { hidden };
    return (await rest('dm', 'post', inCampaign(KINDS[kind].path), { [KINDS[kind].name]: name, ...secrecy, ...more })).id;
  };
  const hideAndRename = (kind: Kind, id: number, name: string) =>
    rest('dm', 'patch', `/${KINDS[kind].path}/${id}`, {
      [KINDS[kind].name]: name,
      ...(kind === 'location' ? { status: 'unexplored' } : { hidden: true }),
    });
  const uploadImage = () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    return request(ctx.app.getHttpServer())
      .post(`/api/v1${inCampaign('attachments')}`)
      .set('Authorization', `Bearer ${tokens.dm}`)
      .field('kind', 'image')
      .attach('file', png, 'letter.png');
  };
  /** An answer without what may differ between any two requests. */
  const plain = ({ status, text }: Answer, id: number): Answer => ({
    status,
    text: text
      .replace(/\/(campaigns|notes)\/\d+/g, '/$1/N')
      .replace(new RegExp(`\\b${id}\\b`, 'g'), 'ID')
      .replace(/"requestId":"[^"]*"/g, ''),
  });
  const expectAsMissing = async (id: number, ask: (id: number) => Promise<Answer>) => {
    const answer = await ask(id);
    expect(plain(answer, id)).toEqual(plain(await ask(MISSING), MISSING));
    return answer;
  };
  const notifications = async (role: Role) => (await rest<PaginatedNotifications>(role, 'get', '/notifications?limit=200')).items;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const server = ctx.app.getHttpServer();
    const dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'things-dm', password: PASSWORD });
    campaignId = (await dmAgent.post('/api/v1/campaigns').send({ name: 'Hidden things' })).body.id;
    const elsewhere = (await dmAgent.post('/api/v1/campaigns').send({ name: 'Elsewhere' })).body.id;
    foreignFight = (await dmAgent.post(`/api/v1/campaigns/${elsewhere}/encounters`).send({ name: 'Their fight' })).body.id;
    userIds.dm = (await dmAgent.get('/api/v1/me')).body.user.id;
    for (const role of ['dm', 'player', 'viewer'] as const) {
      let agent = dmAgent;
      if (role !== 'dm') {
        const username = `things-${role}`;
        userIds[role] = (await dmAgent.post('/api/v1/users').send({ username, password: PASSWORD, serverRole: 'user' })).body.id;
        await dmAgent.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: userIds[role], role });
        agent = request.agent(server);
        await agent.post('/api/v1/auth/login').send({ username, password: PASSWORD });
      }
      tokens[role] = (await agent.post('/api/v1/tokens').send({ name: role, scope: role, writeScope: 'direct', campaignId })).body.token;
      toolsets[role] = ctx.app.get(McpToolsService).buildToolset({ id: String(userIds[role]), name: role, serverRole: 'user' });
    }
    hero = (await rest('dm', 'post', inCampaign('characters'), { name: 'Hero', ownerUserId: String(userIds.player) })).id;
    for (const kind of kinds) secret[kind] = await make(kind, `Vermilion ${kind}`, true);
  });

  afterAll(() => closeTestApp(ctx));

  describe.each(kinds)('a note about a %s', (kind) => {
    it('is refused as for a thing that does not exist while the thing is hidden', async () => {
      const own = await rest('player', 'post', inCampaign('notes'), { body: 'loose' });
      const asks: Array<(id: number) => Promise<Answer>> = [
        (id) => send('viewer', 'post', inCampaign('notes'), { body: 'guess', entityType: kind, entityId: id }),
        (id) => send('player', 'post', inCampaign('notes'), { body: 'guess', visibility: 'party_shared', entityType: kind, entityId: id }),
        (id) => call('player', 'add_note', { campaignId, body: 'guess', entityType: kind, entityId: id }),
        (id) => call('player', 'whisper_to_player', { campaignId, body: 'guess', recipientUserId: String(userIds.dm), entityType: kind, entityId: id }),
        (id) => send('player', 'patch', `/notes/${own.id}`, { entityType: kind, entityId: id }),
      ];
      for (const ask of asks) expect((await expectAsMissing(secret[kind], ask)).status).toBe(404);

      const dmNote = await rest<Note>('dm', 'post', inCampaign('notes'), { body: 'mine', entityType: kind, entityId: secret[kind] });
      expect(dmNote.entityName).toBe(`Vermilion ${kind}`);
    });

    it('keeps working for its author after the thing is hidden, without the name the thing has now', async () => {
      const id = await make(kind, `Seen ${kind}`, false);
      const note = await rest<Note>('player', 'post', inCampaign('notes'), {
        ...{ body: `watch it ${kind}`, visibility: 'party_shared', entityType: kind, entityId: id },
      });
      expect(note.entityName).toBe(`Seen ${kind}`);
      await hideAndRename(kind, id, `Cerulean ${kind}`);

      const anchor = { entityType: kind, entityId: id, entityName: null };
      expect(await rest<Note>('player', 'get', `/notes/${note.id}`)).toMatchObject(anchor);
      expect(await rest<Note>('player', 'patch', `/notes/${note.id}`, { body: `still ${kind}`, entityType: kind, entityId: id })).toMatchObject(anchor);
      expect(await mcp<Note>('player', 'update_note', { noteId: note.id, body: `again ${kind}` })).toMatchObject(anchor);
      expect((await rest<NoteListPage>('player', 'get', inCampaign(`notes?entityType=${kind}&entityId=${id}`))).items).toEqual([
        expect.objectContaining(anchor),
      ]);
      expect((await rest<NoteListPage>('player', 'get', inCampaign(`notes?q=Cerulean`))).items).toEqual([]);
      await rest('player', 'delete', `/notes/${note.id}`);
      expect(await rest<Note>('player', 'post', `/notes/${note.id}/restore`)).toMatchObject(anchor);

      const found = await send('player', 'get', inCampaign(`search?q=${encodeURIComponent(`again ${kind}`)}`));
      expect((JSON.parse(found.text) as { results: SearchResult[] }).results.length).toBeGreaterThan(0);
      expect(found.text).not.toContain('Cerulean');

      // Somebody else reads the words of the note, not what it is about.
      expect(await rest<Note>('viewer', 'get', `/notes/${note.id}`)).toMatchObject({ entityType: null, entityId: null, entityName: null });
      expect((await rest<NoteListPage>('viewer', 'get', inCampaign(`notes?entityType=${kind}&entityId=${id}`))).items).toEqual([]);
      expect(await rest<Note>('dm', 'get', `/notes/${note.id}`)).toMatchObject({ ...anchor, entityName: `Cerulean ${kind}` });
    });

    it('tells no number when a DM shares one about a hidden thing', async () => {
      const body = `The DM says ${kind}`;
      await rest('dm', 'post', inCampaign('notes'), { body, visibility: 'party_shared', entityType: kind, entityId: secret[kind] });
      const shared = (await rest<NoteListPage>('player', 'get', inCampaign('notes'))).items.find((n) => n.body === body);
      expect(shared).toMatchObject({ entityType: null, entityId: null, entityName: null });
      expect((await notifications('player')).find((n) => n.body === body)).toMatchObject({ entityType: null, entityId: null });
      const found = await rest<{ results: SearchResult[] }>('player', 'get', inCampaign(`search?q=${encodeURIComponent(body)}`));
      const hit = found.results.find((r) => r.snippet.includes('DM says') || r.title.includes('DM says'));
      expect(hit).toBeDefined();
      expect(JSON.stringify(found)).not.toContain(`"entityId":${secret[kind]}`);
      expect(JSON.stringify(found)).not.toContain('Vermilion');
    });

    it('brings no news of a discussion about a thing that is hidden by now', async () => {
      const id = await make(kind, `Talk ${kind}`, false);
      await rest('player', 'post', inCampaign('comments'), { body: 'first', entityType: kind, entityId: id });
      await rest('player', 'post', inCampaign('notes'), { body: 'shared', visibility: 'party_shared', entityType: kind, entityId: id });
      await hideAndRename(kind, id, `Cerulean talk ${kind}`);
      await rest('dm', 'post', inCampaign('comments'), { body: `secret talk ${kind}`, entityType: kind, entityId: id });
      const note = `after hiding ${kind}`;
      await rest('dm', 'post', inCampaign('notes'), { body: note, visibility: 'party_shared', entityType: kind, entityId: id });
      const news = await notifications('player');
      expect(news.filter((n) => n.body.includes(`secret talk ${kind}`))).toEqual([]);
      const about = news.filter((n) => n.body === note);
      expect(about.length).toBeGreaterThan(0);
      for (const n of about) expect(n).toMatchObject({ entityType: null, entityId: null });
    });
  });

  it('a check request does not tell the number of a hidden fight', async () => {
    const [made] = await rest<CheckRequest[]>('dm', 'post', inCampaign('check-requests'), {
      ...{ characterIds: [hero], checkId: 'ability:STR', encounterId: secret.encounter },
    });
    expect(made.encounterId).toBe(secret.encounter);
    expect(await rest('player', 'get', inCampaign('check-requests'))).toEqual([expect.objectContaining({ id: made.id, encounterId: null })]);
    expect(await mcp('player', 'list_check_requests', { campaignId })).toEqual([expect.objectContaining({ encounterId: null })]);
    const done = await rest<{ request: CheckRequest }>('player', 'post', `/check-requests/${made.id}/roll`, {});
    expect(done.request.encounterId).toBeNull();
    expect(await rest('dm', 'get', inCampaign('check-requests'))).toEqual([expect.objectContaining({ encounterId: secret.encounter })]);
  });

  it('a check request takes no fight that is not in the campaign', async () => {
    const before = await rest('dm', 'get', inCampaign('check-requests'));
    const asked = { characterIds: [hero], checkId: 'ability:STR' };
    for (const encounterId of [foreignFight, MISSING]) {
      expect((await send('dm', 'post', inCampaign('check-requests'), { ...asked, encounterId })).status).toBe(404);
      expect((await call('dm', 'request_check', { campaignId, ...asked, encounterId })).status).toBe(404);
    }
    expect(await rest('dm', 'get', inCampaign('check-requests'))).toEqual(before);
  });

  it('a faction does not list a member that is in the trash', async () => {
    const faction = await make('faction', 'Guild', false);
    const kept = await make('npc', 'Stays', false, { factionId: faction });
    const trashed = await make('npc', 'Leaves', false, { factionId: faction });
    await rest('dm', 'delete', `/npcs/${trashed}`);
    for (const role of ['dm', 'player'] as const) {
      expect(await rest(role, 'get', `/factions/${faction}`)).toMatchObject({ members: [{ id: kept }] });
    }
  });

  describe('links from things players see to things they do not', () => {
    let quest: number;
    let npc: number;
    let location: number;
    const links = () => ({
      quest: { giverNpcId: secret.npc, parentId: secret.quest },
      npc: { locationId: secret.location, factionId: secret.faction },
      location: { parentId: secret.location },
    });
    const none = { quest: { giverNpcId: null, parentId: null }, npc: { locationId: null, factionId: null }, location: { parentId: null } };

    beforeAll(async () => {
      quest = await make('quest', 'Open quest', false, links().quest);
      npc = await make('npc', 'Open friend', false, links().npc);
      location = await make('location', 'Open place', false, links().location);
      await rest('dm', 'patch', `/campaigns/${campaignId}`, { currentLocationId: secret.location });
    });

    it('are left out of every answer to a player and stay for the DM', async () => {
      for (const [role, want, here] of [
        ['player', none, null],
        ['dm', links(), secret.location],
      ] as const) {
        const pick = (list: Array<{ id: number }>, id: number) => list.find((x) => x.id === id);
        const summary = await rest<{ campaign: Links; quests: []; npcs: []; locations: [] }>(role, 'get', inCampaign('summary'));
        const asked = await mcp<typeof summary>(role, 'get_campaign_summary', { campaignId });
        for (const s of [summary, asked]) {
          expect(s.campaign.currentLocationId).toBe(here);
          expect(pick(s.quests, quest)).toMatchObject(want.quest);
          expect(pick(s.npcs, npc)).toMatchObject(want.npc);
          expect(pick(s.locations, location)).toMatchObject(want.location);
        }
        expect(await rest(role, 'get', `/campaigns/${campaignId}`)).toMatchObject({ currentLocationId: here });
        expect(pick(await rest(role, 'get', '/campaigns'), campaignId)).toMatchObject({ currentLocationId: here });
        expect(pick(await rest(role, 'get', inCampaign('quests')), quest)).toMatchObject(want.quest);
        expect(await rest(role, 'get', `/quests/${quest}`)).toMatchObject(want.quest);
        expect(await mcp(role, 'get_quest', { questId: quest })).toMatchObject(want.quest);
        expect(await rest(role, 'get', `/npcs/${npc}`)).toMatchObject(want.npc);
        expect(await rest(role, 'get', `/locations/${location}`)).toMatchObject(want.location);
      }
    });

    it('are neither told by a proposal nor wiped by one that was written without them', async () => {
      const cases = [
        { kind: 'quest', id: quest, name: { title: 'Open quest' }, gone: none.quest, kept: links().quest },
        { kind: 'npc', id: npc, name: { name: 'Open friend' }, gone: none.npc, kept: links().npc },
        { kind: 'location', id: location, name: { name: 'Open place' }, gone: none.location, kept: links().location },
      ] as const;
      for (const { kind, id, name, gone, kept } of cases) {
        const path = `/${KINDS[kind].path}/${id}`;
        const { proposal } = await rest<{ proposal: Proposal }>('player', 'patch', `${path}?proposed=true`, { ...name, ...gone, body: 'New words' });
        expect(proposal.snapshot).toMatchObject(gone);
        const [listed] = await rest<Proposal[]>('player', 'get', inCampaign('proposals?status=pending'));
        expect(listed).toMatchObject({ id: proposal.id, snapshot: gone });
        await rest('player', 'patch', `/proposals/${proposal.id}`, { payload: { ...name, ...gone, body: 'Newer words' } });
        await rest('dm', 'post', `/proposals/${proposal.id}/approve`, {});
        expect(await rest('dm', 'get', path)).toMatchObject({ ...kept, body: 'Newer words' });
      }
    });
  });

  it('the campaign tells the number of its map only while players may see the map', async () => {
    await rest('dm', 'patch', `/campaigns/${campaignId}`, { currentLocationId: null });
    const { id } = (await uploadImage()).body;
    await rest('dm', 'patch', `/campaigns/${campaignId}`, { mapAttachmentId: id });
    const told = async (role: Role) => [
      (await rest<Links>(role, 'get', `/campaigns/${campaignId}`)).mapAttachmentId,
      (await rest<Links[]>(role, 'get', '/campaigns'))[0].mapAttachmentId,
      (await rest<{ campaign: Links }>(role, 'get', inCampaign('summary'))).campaign.mapAttachmentId,
      (await mcp<{ campaign: Links }>(role, 'get_campaign_summary', { campaignId })).campaign.mapAttachmentId,
    ];
    expect(await told('player')).toEqual([id, id, id, id]);
    await rest('dm', 'post', `/attachments/${id}/hide`);
    expect(await told('player')).toEqual([null, null, null, null]);
    expect(await told('dm')).toEqual([id, id, id, id]);
  });

  it('a player who corrects their own proposal loses no link to a thing that was hidden meanwhile', async () => {
    const before = await make('npc', 'First giver', false);
    const giverNpcId = await make('npc', 'Better giver', false);
    const quest = await make('quest', 'Lost cat', false, { giverNpcId: before });
    const propose = async (method: Method, path: string, body: object) =>
      (await rest<{ proposal: Proposal }>('player', method, `${path}?proposed=true`, body)).proposal.id;
    const change = await propose('patch', `/quests/${quest}`, { body: 'Teh cat', giverNpcId });
    const fresh = await propose('post', inCampaign('quests'), { title: 'Lost dog', body: 'Teh dog', giverNpcId });
    await rest('dm', 'patch', `/npcs/${giverNpcId}`, { hidden: true });
    for (const id of [change, fresh]) {
      const mine = (await rest<Proposal[]>('player', 'get', inCampaign('proposals?status=pending'))).find((p) => p.id === id)!;
      expect(mine.payload).toMatchObject({ giverNpcId: null });
      const saved = await rest<Proposal>('player', 'patch', `/proposals/${id}`, { payload: { ...mine.payload, body: 'The pet' } });
      expect(saved.payload).toMatchObject({ body: 'The pet', giverNpcId: null });
      await rest('dm', 'post', `/proposals/${id}/approve`, {});
      const { entityId } = (await rest<Proposal[]>('dm', 'get', inCampaign('proposals?status=approved'))).find((p) => p.id === id)!;
      expect(await rest('dm', 'get', `/quests/${entityId}`)).toMatchObject({ body: 'The pet', giverNpcId });
    }
  });

  it('a player can still take away a link that they see', async () => {
    const giverNpcId = await make('npc', 'Open giver', false);
    const quest = await make('quest', 'Lost bird', false, { giverNpcId });
    const { proposal } = await rest<{ proposal: Proposal }>('player', 'patch', `/quests/${quest}?proposed=true`, { giverNpcId: null });
    await rest('player', 'patch', `/proposals/${proposal.id}`, { payload: { body: 'Nobody asked', giverNpcId: null } });
    await rest('dm', 'post', `/proposals/${proposal.id}/approve`, {});
    expect(await rest('dm', 'get', `/quests/${quest}`)).toMatchObject({ body: 'Nobody asked', giverNpcId: null });
  });

  it.each([
    ['quest', 'giverNpcId', 'npc'],
    ['quest', 'parentId', 'quest'],
    ['npc', 'locationId', 'location'],
    ['npc', 'factionId', 'faction'],
    ['location', 'parentId', 'location'],
  ] as const)('the answer to a proposal about a %s does not show whether there is a hidden %s', async (kind, field, linked) => {
    const answers = [];
    for (const more of [{ [field]: secret[linked] }, {}]) {
      const id = await make(kind, 'Same name', false, more);
      for (const role of ['player', 'viewer'] as const) {
        const { proposal } = await rest<{ proposal: Proposal }>(role, 'patch', `/${KINDS[kind].path}/${id}?proposed=true`, { [field]: null, body: 'x' });
        const saved = await rest<Proposal>(role, 'patch', `/proposals/${proposal.id}`, { payload: { [field]: null, body: 'y' } });
        answers.push([proposal.payload, saved.payload, proposal.snapshot?.[field]]);
      }
    }
    for (const answer of answers) expect(answer).toEqual(answers[0]);
  });

  it('an approved proposal tells its author no number of a thing that is still hidden', async () => {
    const { proposal } = await rest<{ proposal: Proposal }>('player', 'post', inCampaign('npcs?proposed=true'), { name: 'Idea' });
    await rest('dm', 'post', `/proposals/${proposal.id}/approve`, {});
    const mine = async (role: Role) => (await rest<Proposal[]>(role, 'get', inCampaign('proposals?status=approved'))).find((p) => p.id === proposal.id)!;
    const made = (await mine('dm')).entityId!;
    expect(made).toEqual(expect.any(Number));
    expect((await mine('player')).entityId).toBeNull();
    await rest('dm', 'patch', `/npcs/${made}`, { hidden: false });
    expect((await mine('player')).entityId).toBe(made);
  });

  it('an approved proposal shows its author what the DM changed only once they may see the thing', async () => {
    const read = async (role: Role, id: number) => {
      const own = (await rest<Proposal[]>(role, 'get', inCampaign('proposals'))).find((p) => p.id === id)!;
      const viaMcp = (await mcp<Proposal[]>(role, 'list_proposals', { campaignId })).find((p) => p.id === id)!;
      expect(viaMcp.payload).toEqual(own.payload);
      return own.payload;
    };
    const { proposal } = await rest<{ proposal: Proposal }>('player', 'post', inCampaign('npcs?proposed=true'), { name: 'Old man', body: 'He knows things' });
    const final = { name: 'Vermilion king', body: 'He is the villain', hidden: true };
    await rest('dm', 'post', `/proposals/${proposal.id}/approve`, { payload: final });
    expect(await read('dm', proposal.id)).toMatchObject(final);
    expect(await read('player', proposal.id)).toEqual(proposal.payload);
    const made = (await rest<Proposal[]>('dm', 'get', inCampaign('proposals'))).find((p) => p.id === proposal.id)!.entityId!;
    await rest('dm', 'patch', `/npcs/${made}`, { hidden: false });
    expect(await read('player', proposal.id)).toMatchObject({ name: 'Vermilion king' });

    const open = await make('npc', 'Shopkeeper', false);
    const change = (await rest<{ proposal: Proposal }>('player', 'patch', `/npcs/${open}?proposed=true`, { body: 'Sells rope' })).proposal;
    await rest('dm', 'post', `/proposals/${change.id}/approve`, { payload: { name: 'Vermilion spy', body: 'Sells secrets', hidden: true } });
    expect(await read('player', change.id)).toEqual(change.payload);
  });

  it("a proposal about someone else's sheet does not hand over the sheet", async () => {
    const other = await rest('dm', 'post', inCampaign('characters'), { name: 'Other', ownerUserId: String(userIds.viewer), notes: 'Private past' });
    expect((await send('player', 'get', `/characters/${other.id}`)).status).toBe(403);
    const answer = await send('player', 'patch', `/characters/${other.id}?proposed=true`, { level: 2 });
    expect(answer.status).toBe(202);
    expect(answer.text).not.toContain('Private past');

    // Nor what the DM adds to it, until the sheet is theirs.
    const { id } = (JSON.parse(answer.text) as { proposal: Proposal }).proposal;
    await rest('dm', 'post', `/proposals/${id}/approve`, { payload: { level: 2, notes: 'Cursed by the DM' } });
    const own = async () => (await rest<Proposal[]>('player', 'get', inCampaign('proposals'))).find((p) => p.id === id)!.payload;
    expect(await own()).toEqual({ level: 2 });
    await rest('dm', 'patch', `/characters/${other.id}`, { ownerUserId: String(userIds.player) });
    expect(await own()).toMatchObject({ notes: 'Cursed by the DM' });
  });

  it.each(['npc', 'location'] as const)('a proposal by name does not find a hidden %s', async (kind) => {
    const byName = (name: string) => call('player', `upsert_${kind}`, { campaignId, name, body: 'guess', propose: true });
    const [hit, miss] = [await byName(`Vermilion ${kind}`), await byName(`Nothing ${kind}`)];
    expect(hit.status).toBe(200);
    expect(miss.status).toBe(200);
    expect(JSON.parse(hit.text)).toMatchObject({ proposal: { action: 'create', entityId: null } });
  });

  it('an inbox item does not tell its author which hidden thing it became', async () => {
    const item = await rest('player', 'post', inCampaign('inbox'), { body: 'Who is that?' });
    await rest('dm', 'post', `/notes/${item.id}/resolve`, { entityType: 'npc', entityId: secret.npc });
    expect(await rest<Note>('player', 'get', `/notes/${item.id}`)).toMatchObject({ entityType: null, entityId: null, entityName: null });
  });

  it("nobody reads or finds somebody else's private note through its history", async () => {
    const note = await rest('dm', 'post', inCampaign('notes'), { body: 'The butler did it' });
    await rest('dm', 'patch', `/notes/${note.id}`, { body: 'No, the cook' });
    for (const role of ['player', 'viewer'] as const) {
      await expectAsMissing(note.id, (id) => call(role, 'list_entity_revisions', { entityType: 'note', entityId: id }));
      await expectAsMissing(note.id, (id) => call(role, 'restore_entity_revision', { entityType: 'note', entityId: id, revisionId: 1 }));
      await expectAsMissing(note.id, (id) => send(role, 'get', `/revisions/note/${id}`));
      await expectAsMissing(note.id, (id) => send(role, 'post', `/notes/${id}/restore`));
    }
    expect(await mcp('dm', 'list_entity_revisions', { entityType: 'note', entityId: note.id })).toHaveLength(1);
  });

  describe('a request about one hidden thing is answered as for one that does not exist', () => {
    const asPlayers = async (id: number, asks: Array<(role: Role, id: number) => Promise<Answer>>) => {
      for (const role of ['player', 'viewer'] as const) {
        for (const ask of asks) expect((await expectAsMissing(id, (n) => ask(role, n))).status).toBe(404);
      }
    };
    const everyRequest = (path: string) => [
      (role: Role, id: number) => send(role, 'get', `${path}/${id}`),
      (role: Role, id: number) => send(role, 'patch', `${path}/${id}`, {}),
      (role: Role, id: number) => send(role, 'delete', `${path}/${id}`),
      (role: Role, id: number) => send(role, 'post', `${path}/${id}/restore`),
    ];

    it.each(['quest', 'npc', 'faction', 'location'] as const)('%s', async (kind) => {
      const arg = `${kind}Id`;
      await asPlayers(secret[kind], [
        ...everyRequest(`/${KINDS[kind].path}`),
        (role, id) => send(role, 'get', inCampaign(`comments?entityType=${kind}&entityId=${id}`)),
        (role, id) => send(role, 'get', `/revisions/${kind}/${id}`),
        (role, id) => call(role, 'list_revisions', { entityType: kind, entityId: id }),
        (role, id) => call(role, `get_${kind}`, { [arg]: id }),
        (role, id) => call(role, `delete_${kind}`, { [arg]: id }),
      ]);
    });

    it.each(kinds)('a comment on a hidden %s', async (kind) => {
      const { id } = await rest('dm', 'post', inCampaign('comments'), { body: 'What if they find out?', entityType: kind, entityId: secret[kind] });
      const open = { entityType: 'campaign', entityId: campaignId };
      const revisionId = 424242;
      const asks: Parameters<typeof asPlayers>[1] = [
        ...everyRequest('/comments'),
        (role, n) => send(role, 'patch', `/comments/${n}`, { body: 'guess' }),
        (role, n) => send(role, 'get', `/comments/${n}/revisions`),
        (role, n) => send(role, 'post', `/comments/${n}/revisions/${revisionId}/restore`),
        (role, n) => send(role, 'get', `/revisions/comment/${n}`),
        (role, n) => call(role, 'get_comment', { commentId: n }),
        (role, n) => call(role, 'update_comment', { commentId: n, body: 'guess' }),
        (role, n) => call(role, 'delete_comment', { commentId: n }),
        (role, n) => call(role, 'restore_comment', { commentId: n }),
        (role, n) => call(role, 'list_revisions', { entityType: 'comment', entityId: n }),
        (role, n) => call(role, 'restore_revision', { entityType: 'comment', entityId: n, revisionId }),
        (role, n) => call(role, 'list_entity_revisions', { entityType: 'comment', entityId: n }),
        (role, n) => call(role, 'restore_entity_revision', { entityType: 'comment', entityId: n, revisionId }),
      ];
      await asPlayers(id, [...asks, (role, n) => send(role, 'post', inCampaign('moderation/reports'), { targetType: 'comment', targetId: n, reason: 'other' })]);
      await expectAsMissing(id, (parentId) => send('player', 'post', inCampaign('comments'), { ...open, body: 'guess', parentId }));
      await rest('dm', 'patch', `/campaigns/${campaignId}`, { status: 'paused' });
      try {
        await asPlayers(id, asks);
      } finally {
        await rest('dm', 'patch', `/campaigns/${campaignId}`, { status: 'active' });
      }
      expect(await rest('dm', 'get', `/comments/${id}`)).toMatchObject({ body: 'What if they find out?', deletedAt: null });
    });

    it('timeline event, story arc, story beat and handout', async () => {
      const event = await rest('dm', 'post', inCampaign('timeline'), { title: 'Betrayal', hidden: true });
      const arc = await rest('dm', 'post', inCampaign('arcs'), { title: 'Betrayal' });
      const beat = await rest('dm', 'post', `/arcs/${arc.id}/beats`, { title: 'The knife' });
      await asPlayers(event.id, [...everyRequest('/timeline'), (role, id) => call(role, 'delete_timeline_event', { eventId: id })]);
      await asPlayers(arc.id, [...everyRequest('/arcs'), (role, id) => call(role, 'get_arc', { arcId: id })]);
      await asPlayers(beat.id, [...everyRequest('/beats'), (role, id) => call(role, 'get_beat', { beatId: id })]);
      const upload = await uploadImage();
      expect(upload.body).toMatchObject({ hidden: true });
      await asPlayers(upload.body.id, [
        (role, id) => send(role, 'get', `/attachments/${id}/file`),
        (role, id) => send(role, 'patch', `/attachments/${id}/metadata`, { title: 'x', updatedAt: '2026-01-01T00:00:00.000Z' }),
        (role, id) => send(role, 'post', `/attachments/${id}/reveal`),
        (role, id) => send(role, 'delete', `/attachments/${id}`),
        (role, id) => call(role, 'reveal_attachment', { attachmentId: id }),
        (role, id) => call(role, 'delete_attachment', { attachmentId: id }),
      ]);
    });
  });
});
