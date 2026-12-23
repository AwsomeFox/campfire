import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTestAppNoDevAuth, closeTestApp, type TestAppContext } from './test-app';
import { setAiMapRateLimitMsForTests } from '../src/modules/ai-map/ai-map.service';
import { setAiPortraitRateLimitMsForTests } from '../src/modules/ai-portrait/ai-portrait.service';

/**
 * The server-wide AI off switch must cover AI maps, AI portraits and the inbox sweep, over REST
 * and MCP alike. A real local HTTP server stands in for the provider and counts every request,
 * so "off" is asserted as "nothing left the process", not just as a status code.
 */

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SAYS_ADMIN = /server admin can turn it on/i;

describe('server-wide AI off switch covers maps, portraits and the inbox sweep (e2e)', () => {
  let ctx: TestAppContext;
  let provider: Server;
  let agent: ReturnType<typeof request.agent>;
  let mcp: Client;
  let campaignId: number;
  let calls: string[] = [];
  /** Runs while the provider is handling a request, before it answers. */
  let duringCall: (() => Promise<unknown>) | null = null;
  /** When set, the provider never answers, so only an abort can end the call. */
  let hang = false;

  const setAi = (enabled: boolean) => agent.post('/api/v1/settings/ai/kill').send({ enabled }).expect(200);
  const url = (path: string) => `/api/v1/campaigns/${campaignId}/${path}`;
  const inbox = (body: string) => agent.post(url('inbox')).send({ body }).expect(201);
  async function tool(name: string, args: Record<string, unknown>) {
    const res = await mcp.callTool({ name, arguments: { campaignId, ...args } });
    return { isError: Boolean(res.isError), body: JSON.parse((res.content as Array<{ text: string }>)[0].text) };
  }

  beforeAll(async () => {
    setAiMapRateLimitMsForTests(0);
    setAiPortraitRateLimitMsForTests(0);
    provider = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        void (async () => {
          calls.push(req.url ?? '');
          if (duringCall) await duringCall();
          if (hang) return;
          res.writeHead(200, { 'content-type': 'application/json' });
          if (req.url?.includes('/images/')) {
            res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }));
            return;
          }
          const text = JSON.stringify({ action: 'dismiss', entityType: null, targetId: null, fields: {}, reason: 'banter' });
          res.end(
            JSON.stringify({
              model: 'm',
              status: 'completed',
              output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
              choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
              usage: { input_tokens: 1, output_tokens: 1, prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
          );
        })();
      });
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;

    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    const { port } = ctx.app.getHttpServer().address() as AddressInfo;
    agent = request.agent(ctx.app.getHttpServer());
    await agent.post('/api/v1/auth/setup').send({ username: 'switch-dm', password: 'dm-password-1' }).expect(201);
    campaignId = (await agent.post('/api/v1/campaigns').send({ name: 'Off Switch' }).expect(201)).body.id;
    await agent
      .put(url('ai-provider'))
      .send({ providerType: 'openai', model: 'gpt-image-1', baseUrl: providerUrl, apiKey: 'sk-test-only' })
      .expect(200);
    // Otherwise the sweep withholds the captures and "zero provider calls" would prove nothing.
    await agent.patch(url('members/me/ai-consent')).send({ aiExternalUseConsent: true }).expect(200);
    const token = (await agent.post('/api/v1/tokens').send({ name: 'switch', scope: 'dm', writeScope: 'direct' }).expect(201)).body.token;
    mcp = new Client({ name: 'campfire-ai-switch-e2e', version: '0.0.1' });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
  });

  afterAll(async () => {
    await mcp?.close().catch(() => undefined);
    if (ctx) await closeTestApp(ctx);
    provider.closeAllConnections();
    await new Promise((resolve) => provider.close(resolve));
  });

  beforeEach(() => {
    calls = [];
    duringCall = null;
    hang = false;
  });

  const mapBrief = { prompt: 'a ruined keep', mode: 'battle-map', count: 1 };
  const portraitBrief = { prompt: 'a weathered ranger', count: 1 };

  it('refuses everything on a fresh server, where the switch is off by default', async () => {
    await inbox('The party joked about ducks.');
    for (const [path, body] of [['ai-maps', mapBrief], ['ai-portraits', portraitBrief], ['inbox/sweep', {}]] as const) {
      const res = await agent.post(url(path)).send(body);
      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(SAYS_ADMIN);
    }
    for (const [name, args] of [['generate_ai_map', mapBrief], ['generate_ai_portrait', portraitBrief], ['sweep_inbox', {}]] as const) {
      const res = await tool(name, args);
      expect(res).toMatchObject({ isError: true, body: { error: { status: 403 } } });
      expect(res.body.error.message).toMatch(SAYS_ADMIN);
    }
    expect(calls).toEqual([]);

    // Readiness says so up front.
    for (const [path, body] of [['ai-maps/readiness', mapBrief], ['ai-portraits/readiness', portraitBrief]] as const) {
      const res = await agent.post(url(path)).send(body).expect(201);
      expect(res.body.aiEnabled).toBe(false);
      expect(res.body.warnings[0]).toMatch(SAYS_ADMIN);
    }
    expect((await tool('get_portrait_readiness', portraitBrief)).body.aiEnabled).toBe(false);

    // The first-party procedural generator is not AI and keeps working.
    await agent.post(url('maps/generate')).send({ kind: 'cave' }).expect(201);
  });

  it('works while on, then refuses refine and keeps earlier results usable once switched off', async () => {
    await setAi(true);
    const map = (await agent.post(url('ai-maps')).send(mapBrief).expect(201)).body;
    const portrait = (await agent.post(url('ai-portraits')).send(portraitBrief).expect(201)).body;
    const mcpMap = (await tool('generate_ai_map', mapBrief)).body;
    const mcpPortrait = (await tool('generate_ai_portrait', portraitBrief)).body;
    for (const job of [map, portrait, mcpMap, mcpPortrait]) {
      expect(job).toMatchObject({ status: 'succeeded', method: 'image-provider' });
    }
    expect(calls).toHaveLength(4);
    expect((await agent.post(url('ai-maps/readiness')).send(mapBrief)).body).toMatchObject({ aiEnabled: true });

    await setAi(false);
    calls = [];
    for (const path of [`ai-maps/${map.id}/refine`, `ai-portraits/${portrait.id}/refine`]) {
      const res = await agent.post(url(path)).send({ prompt: 'darker' });
      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(SAYS_ADMIN);
    }
    for (const [name, jobId] of [['refine_ai_map', mcpMap.id], ['refine_ai_portrait', mcpPortrait.id]] as const) {
      const res = await tool(name, { jobId, prompt: 'darker' });
      expect(res).toMatchObject({ isError: true, body: { error: { status: 403 } } });
    }

    expect((await agent.get(url(`ai-maps/${map.id}`)).expect(200)).body.previews).toHaveLength(1);
    expect((await agent.get(url(`ai-portraits/${portrait.id}`)).expect(200)).body.previews).toHaveLength(1);
    expect((await tool('get_map_generation', { jobId: mcpMap.id })).body.previews).toHaveLength(1);
    const attached = await agent.post(url(`ai-maps/${map.id}/attach`)).send({ previewId: map.previews[0].id }).expect(201);
    const character = await agent.post(url('characters')).send({ name: 'Mira' }).expect(201);
    await agent
      .post(url(`ai-portraits/${portrait.id}/attach`))
      .send({ previewId: portrait.previews[0].id, entityType: 'character', entityId: character.body.id })
      .expect(201);
    const listed = await agent.get(url('attachments')).expect(200);
    expect(listed.body.map((a: { id: number }) => a.id)).toContain(attached.body.attachment.id);
    await agent.get(`/api/v1/attachments/${attached.body.attachment.id}/file`).expect(200);
    await agent.delete(`/api/v1/attachments/${attached.body.attachment.id}`).expect((res) => expect(res.status).toBeLessThan(300));
    expect(calls).toEqual([]);
  });

  it.each([['ai-maps', mapBrief], ['ai-portraits', portraitBrief]])(
    'cancels a %s call in flight when the kill switch is hit',
    async (path, body) => {
      await setAi(true);
      hang = true;
      duringCall = () => setAi(false);
      const res = await agent.post(url(path)).send(body).expect(201);
      expect(calls).toHaveLength(1);
      expect(res.body).toMatchObject({ status: 'cancelled', previews: [] });
      expect(res.body.error).toMatch(SAYS_ADMIN);
    },
  );

  it('stops a running sweep at the next item: no further calls, and unhandled items stay open', async () => {
    await setAi(true);
    await inbox('The party joked about geese.');
    await inbox('The party joked about swans.');
    const openBefore = (await agent.get(url('inbox')).expect(200)).body.total;
    expect(openBefore).toBeGreaterThan(1);
    duringCall = () => setAi(false);

    const res = await agent.post(url('inbox/sweep')).expect(201);
    expect(calls).toHaveLength(1);
    expect(res.body.job).toMatchObject({ status: 'disabled', disabledReason: 'server-ai-off', itemsSkipped: 1 });
    expect(res.body.job.detail).toMatch(SAYS_ADMIN);
    expect((await agent.get(url('inbox')).expect(200)).body.total).toBe(openBefore - 1);
    // The finished job stays readable while AI is off.
    const stored = (await agent.get(url(`inbox/sweep/${res.body.job.id}`)).expect(200)).body;
    expect(stored.items).toHaveLength(1);
    expect(stored.job.disabledReason).toBe('server-ai-off');

    // Switched back on, the next sweep picks up exactly what was left.
    duringCall = null;
    calls = [];
    await setAi(true);
    const resumed = await tool('sweep_inbox', {});
    expect(resumed.body.job).toMatchObject({ status: 'succeeded', itemsTotal: openBefore - 1 });
    expect(calls).toHaveLength(openBefore - 1);
  });
});
