import request from 'supertest';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

const REFUSED = 'Temporary DM rights do not cover this. Ask a permanent DM of this campaign.';
const EVERYTHING = ['dm', 'membership_admin', 'destructive'];

/** Lent DM rights run a game. They give nobody a way in, and no copy of the campaign, that outlasts them. */
describe('lent DM rights: no invites, no copy of the campaign and no new DMs', () => {
  let ctx: TestAppContext;
  let server: ReturnType<TestAppContext['app']['getHttpServer']>;
  let owner: ReturnType<typeof request.agent>;
  let guest: ReturnType<typeof request.agent>;
  let guestId: number;
  let campaignId: number;
  let at: string;
  const tokens: Record<string, string> = {};

  const signIn = async (login: object) => {
    const agent = request.agent(server);
    await agent.post('/api/v1/auth/login').send(login).expect((res) => expect(res.status).toBeLessThan(300));
    return agent;
  };
  const lend = async (scopes: string[]) =>
    (
      await owner
        .post(`${at}/members/grants`)
        .send({ granteeUserId: guestId, scopes, expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
        .expect(201)
    ).body.id as number;
  const mint = async (who: ReturnType<typeof request.agent>, body: object) =>
    (await who.post('/api/v1/tokens').send({ name: 'mine', scope: 'dm', writeScope: 'direct', ...body }).expect(201)).body.token as string;
  const mcp = async (token: string, name: string, args: object = {}) => {
    const res = await request(server)
      .post('/mcp')
      .set({ Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' })
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { campaignId, ...args } } })
      .expect(200);
    const { isError, content } = res.body.result;
    return isError ? (JSON.parse(content[0].text).error.message as string) : 'ok';
  };
  /** Every request that would let somebody in, or take the campaign along. */
  const CLOSED = [
    ['post', '/invites', { role: 'viewer' }],
    ['put', '/invites/policy', { enabled: true }],
    ['get', '/clone/preview', undefined],
    ['post', '/clone', { mode: 'full' }],
    ['post', '/clone', { mode: 'template' }],
    ['get', '/export/preview', undefined],
    ['get', '/export', undefined],
    ['get', '/export?format=mdzip', undefined],
    ['get', '/export?profile=handoff', undefined],
    ['get', '/export?profile=publish&dmSecrets=true', undefined],
  ] as const;
  const CLOSED_TOOLS: Array<[string, object]> = [
    ['create_invite', { role: 'viewer' }],
    ['set_invite_policy', { enabled: true }],
    ['export_campaign', {}],
  ];
  const answers = async (send: (method: 'get' | 'post' | 'put', path: string) => request.Test) => {
    const out: Array<[string, string, number, string]> = [];
    for (const [method, path, body] of CLOSED) {
      const res = await send(method, `${at}${path}`).send(body);
      out.push([method, path, res.status, res.status === 403 ? res.body.message : '']);
    }
    return out;
  };
  const refusedAll = CLOSED.map(([method, path]) => [method, path, 403, REFUSED]);
  const names = async (who: ReturnType<typeof request.agent>) =>
    (await who.get('/api/v1/campaigns').expect(200)).body.map((c: { name: string }) => c.name);

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    server = ctx.app.getHttpServer();
    owner = request.agent(server);
    await owner.post('/api/v1/auth/setup').send({ username: 'lender', password: 'owner-password-1' }).expect(201);
    const login = { username: 'borrower', password: 'user-password-1' };
    guestId = (await owner.post('/api/v1/users').send(login).expect(201)).body.id;
    guest = await signIn(login);
  });

  beforeEach(async () => {
    campaignId = (await owner.post('/api/v1/campaigns').send({ name: 'Lent out' }).expect(201)).body.id;
    at = `/api/v1/campaigns/${campaignId}`;
    await owner.post(`${at}/members`).send({ userId: guestId, role: 'player' }).expect(201);
  });

  afterAll(async () => closeTestApp(ctx));

  it.each([[['dm']], [EVERYTHING]])('refuses a guest DM with %j, by session and by token', async (scopes) => {
    await lend(scopes);
    tokens.direct = await mint(guest, {});
    tokens.bound = await mint(guest, { campaignId });
    const before = await names(guest);

    expect(await answers((method, path) => guest[method](path))).toEqual(refusedAll);
    for (const token of [tokens.direct, tokens.bound]) {
      expect(await answers((method, path) => request(server)[method](path).set('Authorization', `Bearer ${token}`))).toEqual(refusedAll);
      for (const [name, args] of CLOSED_TOOLS) expect([name, await mcp(token, name, args)]).toEqual([name, REFUSED]);
    }

    expect((await owner.get(`${at}/invites`).expect(200)).body).toEqual([]);
    expect(await names(guest)).toEqual(before);
    // Their own things stay theirs, and running the game is what the rights are for.
    await guest.get(`${at}/export/me`).expect(200);
    await guest.post(`${at}/quests`).send({ title: 'Tonight' }).expect(201);
  });

  it.each([[['dm', 'membership_admin']], [EVERYTHING]])('lets a guest DM with %j make nobody a DM, for good or for a while', async (scopes) => {
    const friend = { username: `friend-${campaignId}`, password: 'user-password-1' };
    const friendId = (await owner.post('/api/v1/users').send(friend).expect(201)).body.id as number;
    const seats = async () =>
      (await owner.get(`${at}/members`).expect(200)).body as Array<{ id: number; userId: number; role: string }>;
    const own = (await seats()).find((m) => m.userId === guestId)!.id;
    const grantId = await lend(scopes);
    const token = await mint(guest, {});
    const callers = [
      (test: request.Test) => test,
      (test: request.Test) => test.set('Authorization', `Bearer ${token}`),
    ];

    for (const [index, as] of callers.entries()) {
      const from = index === 0 ? guest : request(server);
      const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
      const tries = [
        await as(from.patch(`${at}/members/${own}`)).send({ role: 'dm' }),
        await as(from.post(`${at}/members`)).send({ userId: friendId, role: 'dm' }),
        await as(from.post(`${at}/members/grants`)).send({ granteeUserId: guestId, scopes: ['dm'], expiresAt }),
        await as(from.post(`${at}/members/grants`)).send({ granteeUserId: guestId, scopes: ['membership_admin'], expiresAt }),
      ];
      expect(tries.map((res) => [res.status, res.body.message])).toEqual(tries.map(() => [403, REFUSED]));
      // The MCP door takes a signed-in person as well as a token.
      for (const [name, args] of [
        ['update_member', { memberId: own, role: 'dm' }],
        ['add_member', { userId: friendId, role: 'dm' }],
      ] as const) {
        const res = await as(from.post('/mcp'))
          .set('Accept', 'application/json, text/event-stream')
          .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { campaignId, ...args } } })
          .expect(200);
        const { isError, content } = res.body.result;
        expect([name, isError && JSON.parse(content[0].text).error.message]).toEqual([name, REFUSED]);
      }
    }

    // Managing players and viewers is what the scope is for.
    const added = await guest.post(`${at}/members`).send({ userId: friendId, role: 'viewer' }).expect(201);
    await guest.patch(`${at}/members/${added.body.id}`).send({ role: 'player' }).expect(200);

    await owner.post(`${at}/members/grants/${grantId}/revoke`).expect(201);
    expect((await seats()).filter((m) => m.role === 'dm')).toHaveLength(1);
    expect((await owner.get(`${at}/members/grants`).expect(200)).body).toHaveLength(1);
    expect(await answers((method, path) => guest[method](path))).toEqual(CLOSED.map(([method, path]) => [method, path, 403, 'Requires role: dm']));
  });

  it('lets a guest DM shut the door, but not open it again', async () => {
    const { code, id } = (await owner.post(`${at}/invites`).send({ role: 'viewer' }).expect(201)).body;
    await lend(['dm']);

    await guest.put(`${at}/invites/policy`).send({ enabled: false }).expect(200);
    await request(server).get(`/api/v1/invites/${code}`).expect(404);
    await guest.put(`${at}/invites/policy`).send({ enabled: true }).expect(403);
    await request(server).get(`/api/v1/invites/${code}`).expect(404);
    await owner.put(`${at}/invites/policy`).send({ enabled: true }).expect(200);
    await request(server).get(`/api/v1/invites/${code}`).expect(200);

    await guest.delete(`${at}/invites/${id}`).expect(204);
    await guest.delete(`${at}/invites`).expect(200);
  });

  it('says in /me that the DM role is lent, only while it is', async () => {
    const seat = async () => {
      const { role, lentDm } = (await guest.get('/api/v1/me').expect(200)).body.memberships.find(
        (m: { campaignId: number }) => m.campaignId === campaignId,
      );
      return { role, lentDm };
    };
    expect(await seat()).toEqual({ role: 'player', lentDm: undefined });
    const grantId = await lend(['dm']);
    expect(await seat()).toEqual({ role: 'dm', lentDm: true });
    await owner.post(`${at}/members/grants/${grantId}/revoke`).expect(201);
    expect(await seat()).toEqual({ role: 'player', lentDm: undefined });
  });

  it('a token made while the rights were lent is a player token once they end', async () => {
    const grantId = await lend(EVERYTHING);
    const token = await mint(guest, { campaignId });
    expect(await mcp(token, 'update_campaign', { description: 'While lent' })).toBe('ok');
    await owner.post(`${at}/members/grants/${grantId}/revoke`).expect(201);
    for (const [name, args] of [...CLOSED_TOOLS, ['update_campaign', { description: 'Later' }] as [string, object]]) {
      expect([name, await mcp(token, name, args)]).toEqual([name, 'Requires role: dm']);
    }
  });

  it('a DM with their own seat keeps all of it, also when somebody lent them the rights as well', async () => {
    const memberId = (await owner.get(`${at}/members`).expect(200)).body.find((m: { userId: number }) => m.userId === guestId).id;
    await lend(['dm']);
    await owner.patch(`${at}/members/${memberId}`).send({ role: 'dm' }).expect(200);
    const token = await mint(guest, {});

    for (const who of [owner, guest]) {
      expect((await answers((method, path) => who[method](path))).filter(([, , status]) => status >= 300)).toEqual([]);
    }
    for (const [name, args] of CLOSED_TOOLS) expect([name, await mcp(token, name, args)]).toEqual([name, 'ok']);
    const seat = (await guest.get('/api/v1/me').expect(200)).body.memberships.find((m: { campaignId: number }) => m.campaignId === campaignId);
    expect(seat).toMatchObject({ role: 'dm' });
    expect(seat.lentDm).toBeUndefined();
  });
});
