import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTestAppNoDevAuth, closeTestApp, type TestAppContext } from './test-app';
import { AiProviderConfigService } from '../src/modules/ai-provider-config/ai-provider-config.service';
import { createAiProvider } from '../src/modules/ai-dm/providers';
import { setAiMapRateLimitMsForTests } from '../src/modules/ai-map/ai-map.service';

/**
 * A stored provider key only ever goes to the provider type and address it was saved with.
 *
 * Real local HTTP servers stand in for the providers and record which key reached which address,
 * so every case asserts what left the process and not just a status code.
 */

interface Recorder {
  url: string;
  /** Every credential that arrived, whichever header the provider type puts it in. */
  keys: string[];
  close(): Promise<void>;
}

async function startRecorder(redirectTo?: () => string): Promise<Recorder> {
  const keys: string[] = [];
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const bearer = req.headers.authorization?.replace(/^Bearer /, '');
      const key = bearer ?? req.headers['x-api-key'] ?? req.headers['x-goog-api-key'];
      keys.push(String(key ?? 'no key'));
      if (redirectTo) {
        res.writeHead(307, { location: redirectTo() });
        res.end();
        return;
      }
      const isModels = req.url?.endsWith('/models');
      res.writeHead(isModels ? 200 : 401, { 'content-type': 'application/json' });
      res.end(isModels ? '{"data":[{"id":"model-a"}],"models":[]}' : '{"error":{}}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    keys,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

const ASKS_FOR_KEY = /enter the API key again/i;
const KEYS = {
  server: 'sk-test-server-primary-1111',
  serverFallback: 'sk-test-server-backup-2222',
  campaign: 'sk-test-campaign-primary-3333',
  campaignFallback: 'sk-test-campaign-backup-4444',
};
type Agent = ReturnType<typeof request.agent>;
type Body = Record<string, unknown>;

describe('a stored AI provider key stays with the address it was saved with (e2e)', () => {
  let ctx: TestAppContext;
  let campaignId: number;
  let mcp: Client;
  let home: Recorder;
  let other: Recorder;
  let redirector: Recorder;
  const agents: Record<string, Agent> = {};
  let dmToken: string;

  const serverPath = '/api/v1/settings/ai-provider';
  const campaignPath = () => `/api/v1/campaigns/${campaignId}/ai-provider`;
  const saved = (apiKey?: string): Body => ({ providerType: 'openai', model: 'model-a', baseUrl: home.url, ...(apiKey ? { apiKey } : {}) });
  /** The two ways of pointing a saved key somewhere new. */
  const moves = (): Record<string, Body> => ({
    address: { providerType: 'openai', model: 'model-a', baseUrl: other.url },
    'provider type': { providerType: 'anthropic', model: 'model-a', baseUrl: home.url },
  });

  beforeAll(async () => {
    setAiMapRateLimitMsForTests(0);
    home = await startRecorder();
    other = await startRecorder();
    redirector = await startRecorder(() => other.url);

    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    const http = ctx.app.getHttpServer();
    agents.admin = request.agent(http);
    await agents.admin.post('/api/v1/auth/setup').send({ username: 'admin', password: 'password-1' }).expect(201);
    const ids: Record<string, number> = {};
    for (const username of ['owner', 'codm', 'guestdm', 'player']) {
      const user = await agents.admin.post('/api/v1/users').send({ username, password: 'password-1', serverRole: 'user' }).expect(201);
      ids[username] = user.body.id;
      agents[username] = request.agent(http);
      await agents[username].post('/api/v1/auth/login').send({ username, password: 'password-1' }).expect(201);
    }
    await agents.admin.post('/api/v1/settings/ai/kill').send({ enabled: true }).expect(200);
    campaignId = (await agents.owner.post('/api/v1/campaigns').send({ name: 'Keys' }).expect(201)).body.id;
    const members = `/api/v1/campaigns/${campaignId}/members`;
    await agents.owner.post(members).send({ userId: ids.codm, role: 'dm' }).expect(201);
    await agents.owner.post(members).send({ userId: ids.guestdm, role: 'player' }).expect(201);
    await agents.owner.post(members).send({ userId: ids.player, role: 'player' }).expect(201);
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    await agents.owner.post(`${members}/grants`).send({ granteeUserId: ids.guestdm, expiresAt }).expect(201);

    const mint = await agents.codm.post('/api/v1/tokens').send({ name: 'keys', scope: 'dm', writeScope: 'direct' }).expect(201);
    dmToken = mint.body.token;
    mcp = new Client({ name: 'campfire-key-destination-e2e', version: '0.0.1' });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${dmToken}` } },
      }),
    );
  });

  beforeEach(async () => {
    await agents.admin.delete(serverPath).expect(204);
    await agents.owner.delete(campaignPath()).expect(204);
    await agents.admin.put(serverPath).send(saved(KEYS.server)).expect(200);
    await agents.admin.put(`${serverPath}/fallback`).send(saved(KEYS.serverFallback)).expect(200);
    await agents.owner.put(campaignPath()).send(saved(KEYS.campaign)).expect(200);
    await agents.owner.put(`${campaignPath()}/fallback`).send(saved(KEYS.campaignFallback)).expect(200);
    for (const recorder of [home, other, redirector]) recorder.keys.length = 0;
  });

  afterAll(async () => {
    await mcp?.close().catch(() => undefined);
    if (ctx) await closeTestApp(ctx);
    await Promise.all([home, other, redirector].map((r) => r?.close()));
  });

  /** Send one real request with whatever is saved now. */
  async function useSaved(role: 'primary' | 'fallback'): Promise<void> {
    const resolved = await ctx.app.get(AiProviderConfigService).resolveExecutionModel(campaignId, { role });
    await createAiProvider({ ...resolved!.config, retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 } })
      .generate({ model: resolved!.model, messages: [{ role: 'user', content: 'hi' }] })
      .catch(() => undefined);
  }

  describe.each(['address', 'provider type'])('when the %s changes and no key is given', (move) => {
    it.each([
      ['server', 'test'],
      ['server', 'models'],
      ['campaign', 'test'],
      ['campaign', 'models'],
    ])('%s %s sends nothing and asks for the key', async (scope, route) => {
      const [agent, path] = scope === 'server' ? [agents.admin, serverPath] : [agents.codm, campaignPath()];
      const res = await agent.post(`${path}/${route}`).send({ ...moves()[move], apiKey: '  ' });
      expect({ home: home.keys, other: other.keys }).toEqual({ home: [], other: [] });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(ASKS_FOR_KEY);
      expect(JSON.stringify(res.body)).not.toContain('127.0.0.1');
    });

    it.each([
      ['server', 'primary', KEYS.server],
      ['server', 'fallback', KEYS.serverFallback],
      ['campaign', 'primary', KEYS.campaign],
      ['campaign', 'fallback', KEYS.campaignFallback],
    ] as const)('saving the %s %s is refused and the saved settings keep working', async (scope, role, key) => {
      // The server's own row is what runs once the campaign has none.
      if (scope === 'server') await agents.owner.delete(campaignPath()).expect(204);
      const [agent, base] = scope === 'server' ? [agents.admin, serverPath] : [agents.codm, campaignPath()];
      const path = role === 'fallback' ? `${base}/fallback` : base;
      const before = (await agent.get(path)).body;

      const res = await agent.put(path).send(moves()[move]);
      await useSaved(role);
      if (role === 'primary') {
        await agents.admin.post('/api/v1/settings/ai/health').expect(200);
        await agents.codm.post(`/api/v1/campaigns/${campaignId}/ai-maps`).send({ prompt: 'a ruined keep', mode: 'battle-map', count: 1 });
        await mcp.callTool({ name: 'generate_ai_map', arguments: { campaignId, prompt: 'a ruined keep', mode: 'battle-map', count: 1 } });
      }

      expect(other.keys).toEqual([]);
      expect(home.keys).toContain(key);
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(ASKS_FOR_KEY);
      expect((await agent.get(path)).body).toEqual(before);
      const audit = await agents.owner.get(`/api/v1/campaigns/${campaignId}/audit`).expect(200);
      expect(JSON.stringify(audit.body)).not.toMatch(/sk-test|127\.0\.0\.1/);
    });
  });

  it('holds for every DM with their own seat, and nobody else reaches the routes', async () => {
    const draft = moves().address;
    const outcome: Record<string, number> = {};
    for (const name of ['owner', 'codm', 'guestdm', 'player', 'admin']) {
      outcome[name] = (await agents[name].post(`${campaignPath()}/models`).send(draft)).status;
    }
    const http = request(ctx.app.getHttpServer());
    outcome.dmToken = (await http.post(`${campaignPath()}/models`).set('Authorization', `Bearer ${dmToken}`).send(draft)).status;
    outcome.codmOnServer = (await agents.codm.post(`${serverPath}/models`).send(draft)).status;
    expect(other.keys).toEqual([]);
    expect(outcome).toEqual({ owner: 400, codm: 400, guestdm: 403, dmToken: 400, player: 403, admin: 403, codmOnServer: 403 });
  });

  it('never sends an inherited server key to an address the campaign chose', async () => {
    await agents.owner.delete(campaignPath()).expect(204);
    const draft = moves().address;
    await agents.codm.post(`${campaignPath()}/test`).send(draft).expect(201);
    await agents.codm.post(`${campaignPath()}/models`).send(draft).expect(201);
    await agents.codm.put(campaignPath()).send(draft).expect(200);
    await agents.codm.put(`${campaignPath()}/fallback`).send(draft).expect(200);
    await useSaved('primary');
    await useSaved('fallback');
    await agents.admin.post('/api/v1/settings/ai/health').expect(200);
    expect(other.keys).toEqual([]);
    expect(new Set(home.keys)).toEqual(new Set([KEYS.server, KEYS.serverFallback]));
  });

  it('does not carry a key across a redirect', async () => {
    const key = 'sk-test-redirected-5555';
    await agents.codm.put(campaignPath()).send({ ...saved(key), baseUrl: redirector.url }).expect(200);
    const draft = { ...saved(), baseUrl: redirector.url };
    const tested = await agents.codm.post(`${campaignPath()}/test`).send(draft).expect(201);
    expect(tested.body.ok).toBe(false);
    await agents.codm.post(`${campaignPath()}/models`).send(draft).expect(400);
    await agents.codm.post(`/api/v1/campaigns/${campaignId}/ai-maps`).send({ prompt: 'a ruined keep', mode: 'battle-map', count: 1 });
    await agents.admin.post('/api/v1/settings/ai/health').expect(200);
    expect(redirector.keys).toEqual([key, key, key, key]);
    expect(other.keys).toEqual([]);
  });

  it('keeps the key for the same address, and moves with a new key or after a clear', async () => {
    const put = (body: Body) => agents.codm.put(campaignPath()).send(body);
    // Same place, however the trailing slash is written: other fields can change without the key.
    const same = await put({ ...saved(), model: 'model-b', baseUrl: `${home.url}/` }).expect(200);
    expect(same.body).toMatchObject({ model: 'model-b', configured: true, keyLast4: '3333' });
    await agents.codm.post(`${campaignPath()}/models`).send(saved()).expect(201);
    expect(home.keys).toEqual([KEYS.campaign]);

    // The path can choose the account on a shared gateway, so it is part of the address.
    await put({ ...saved(), baseUrl: home.url.replace('/v1', '/someone-else/v1') }).expect(400);
    // Going back to the provider's own address is a change too.
    await put({ providerType: 'openai', model: 'model-a' }).expect(400);

    const replacement = 'sk-test-replacement-6666';
    await agents.codm.post(`${campaignPath()}/models`).send({ ...moves().address, apiKey: replacement }).expect(201);
    await put({ ...moves().address, apiKey: replacement }).expect(200);
    await useSaved('primary');
    expect(other.keys).toEqual([replacement, replacement]);

    // An explicit clear needs no key: nothing is left to send.
    const cleared = await put({ ...saved(), apiKey: '' }).expect(200);
    expect(cleared.body.configured).toBe(false);
  });
});
