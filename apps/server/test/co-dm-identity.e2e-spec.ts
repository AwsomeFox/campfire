import request from 'supertest';
import type { AuditEntry, EncounterCommitResult } from '@campfire/schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { aiSeatId } from '../src/common/user.types';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

const PASSWORD = 'co-dm-password-1';

/** Two people run one campaign: what one of them does stays theirs. */
describe('two DMs of one campaign (e2e, REST + MCP)', () => {
  let ctx: TestAppContext;
  let baseUrl: string;
  let campaignId: number;
  let first: ReturnType<typeof request.agent>;
  let second: ReturnType<typeof request.agent>;
  const clients: Client[] = [];

  const newToken = async (agent: typeof first, name: string): Promise<string> =>
    (await agent.post('/api/v1/tokens').send({ name, scope: 'dm', writeScope: 'direct' }).expect(201)).body.token;
  const mcp = async (token: string, name: string, args: Record<string, unknown>): Promise<unknown> => {
    const client = new Client({ name: 'co-dm', version: '0.0.1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    if (res.isError) throw new Error(res.content[0].text);
    return JSON.parse(res.content[0].text);
  };

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    const server = ctx.app.getHttpServer();
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    first = request.agent(server);
    await first.post('/api/v1/auth/setup').send({ username: 'first-dm', password: PASSWORD }).expect(201);
    campaignId = (await first.post('/api/v1/campaigns').send({ name: 'Shared table' }).expect(201)).body.id;
    const userId = (await first.post('/api/v1/users').send({ username: 'second-dm', password: PASSWORD, serverRole: 'user' }).expect(201)).body.id;
    await first.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId, role: 'dm' }).expect(201);
    second = request.agent(server);
    await second.post('/api/v1/auth/login').send({ username: 'second-dm', password: PASSWORD });
  });
  afterAll(async () => {
    for (const client of clients) await client.close();
    await closeTestApp(ctx);
  });

  it('the same retry key of two DMs makes two encounters, and a retry still makes none', async () => {
    const wolf = await first.post(`/api/v1/campaigns/${campaignId}/homebrew`).send({ name: 'Wolf', slug: 'wolf', type: 'monster', data: {} }).expect(201);
    const body = (name: string) => ({ idempotencyKey: 'ambush-1', name, roster: [{ slotId: 's1', ruleEntryId: wolf.body.id, count: 1, seed: 1 }] });
    const rest = async (agent: typeof first, name: string): Promise<EncounterCommitResult> =>
      (await agent.post(`/api/v1/campaigns/${campaignId}/encounters/commit`).send(body(name)).expect(201)).body;
    const token = await newToken(second, 'prep');

    const mine = await rest(first, 'Mine');
    const theirs = (await mcp(token, 'commit_encounter', { campaignId, ...body('Theirs') })) as EncounterCommitResult;
    expect(theirs).toMatchObject({ idempotent: false, encounter: { name: 'Theirs' } });

    expect(await rest(first, 'Mine')).toMatchObject({ idempotent: true, encounter: { id: mine.encounter.id } });
    // The same person, over the other surface.
    expect(await rest(second, 'Theirs')).toMatchObject({ idempotent: true, encounter: { id: theirs.encounter.id } });
  });

  it('a token that is named like the seat of the AI does not look like the AI in the activity log', async () => {
    const token = await newToken(second, aiSeatId(campaignId));
    const create = { name: 'Bandits' };
    await request(ctx.app.getHttpServer()).post(`/api/v1/campaigns/${campaignId}/encounters`).set('Authorization', `Bearer ${token}`).send(create).expect(201);
    await mcp(token, 'create_encounter', { campaignId, ...create });
    const log = (await first.get(`/api/v1/campaigns/${campaignId}/audit?limit=100`).expect(200)).body;
    const entries = ((log.items ?? log) as AuditEntry[]).filter((entry) => entry.action === 'encounter.create');
    expect(entries.map((entry) => entry.actor)).toEqual([1, 2].map(() => `token:ai-dm-seat:${campaignId} (not the AI)`));
  });
});
