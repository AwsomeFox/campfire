import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { oauthClients } from '../src/db/schema';
import { createTestAppNoDevAuth, closeTestApp, type TestAppContext } from './test-app';

/**
 * Issue #37 — MCP OAuth authorization flow (Campfire as a minimal OAuth 2.1 AS)
 * so /mcp can be added as a Claude connector. Exercises: the discovery metadata
 * (protected-resource + authorization-server), the WWW-Authenticate challenge,
 * Dynamic Client Registration, the full authorization_code + PKCE flow through a
 * login/consent page, using the issued bearer token on /mcp, refresh, revocation,
 * role/campaign caps, and that the static-PAT path is unaffected.
 */

interface TextContent {
  type: 'text';
  text: string;
}
function parseResult(result: unknown): unknown {
  return JSON.parse((result as { content: TextContent[] }).content[0].text);
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/** The hidden fields of an approval page, exactly as a browser would submit them. */
function hiddenFields(html: string): Record<string, string> {
  const decode = (v: string) =>
    v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return Object.fromEntries(
    [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], decode(m[2])]),
  );
}

/** Where the page that answers a submitted form sends the browser. */
function returnUrl(res: request.Response): URL {
  expect(res.status).toBe(200);
  expect(res.headers.location).toBeUndefined();
  const refresh = /<meta http-equiv="refresh" content="0;url=([^"]*)">/.exec(res.text);
  const link = /<a href="([^"]*)" rel="noreferrer">/.exec(res.text);
  expect(refresh).not.toBeNull();
  expect(link![1]).toBe(refresh![1]);
  return new URL(refresh![1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
}

type Agent = ReturnType<typeof request.agent>;

const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

describe('mcp oauth authorization flow (e2e)', () => {
  let ctx: TestAppContext;
  let baseUrl: string;
  let server: import('http').Server;
  let agent: Agent;
  let playerAgent: Agent;
  let viewerAgent: Agent;
  let campaignId: number;
  let patToken: string;
  const clients: Client[] = [];

  async function mcpClient(bearer: string): Promise<Client> {
    const client = new Client({ name: 'campfire-oauth-e2e', version: '0.0.1' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  }

  /** Register a public (PKCE) client via Dynamic Client Registration. */
  async function registerClient(redirectUri = REDIRECT_URI, clientName = 'Claude'): Promise<string> {
    const res = await request(server)
      .post('/oauth/register')
      .send({ client_name: clientName, redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' });
    expect(res.status).toBe(201);
    expect(res.body.client_id).toMatch(/^cf_client_/);
    expect(res.body.client_secret).toBeUndefined(); // public client
    return res.body.client_id as string;
  }

  function authorizeParams(clientId: string, extra: Record<string, string> = {}): Record<string, string> {
    return {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
      ...extra,
    };
  }

  /** Open the approval page and submit its own form, with `fields` as the person's choices (or as tampering). */
  async function submitApproval(who: Agent, params: Record<string, string>, fields: Record<string, string> = {}) {
    const page = await who.get('/oauth/authorize').query(params);
    expect(page.status).toBe(200);
    return who
      .post('/oauth/authorize')
      .type('form')
      .send({ ...hiddenFields(page.text), campaign_id: 'all', decision: 'approve', ...fields });
  }

  function expectRefused(res: request.Response, status: number, message: string): void {
    expect(res.status).toBe(status);
    expect(res.headers.location).toBeUndefined();
    expect(res.text).not.toContain('http-equiv="refresh"');
    expect(res.text).toContain(message);
  }

  async function issueAuthorizationCode(clientId: string, challenge: string): Promise<string> {
    const res = await submitApproval(agent, authorizeParams(clientId, { code_challenge: challenge }));
    const code = returnUrl(res).searchParams.get('code');
    expect(code).toMatch(/^cf_oac_/);
    return code as string;
  }

  /** The status a tool call gets with this token, or 'ok'. */
  async function tryTool(bearer: string, name: string, args: Record<string, unknown>): Promise<number | 'ok'> {
    const client = await mcpClient(bearer);
    const res = await client.callTool({ name, arguments: args });
    return res.isError ? (parseResult(res) as { error: { status: number } }).error.status : 'ok';
  }

  const tryCreateQuest = (bearer: string) => tryTool(bearer, 'create_quest', { campaignId, title: '#2233 quest', body: 'body' });

  async function exchangeAuthorizationCode(clientId: string, code: string, verifier: string) {
    return request(server).post('/oauth/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
    });
  }

  /** Walk the authorize (consent) + token exchange, returning the token response. */
  async function runFlow(
    opts: { clientId: string; role?: string | null; campaignId?: string; scope?: string; who?: Agent },
  ): Promise<{
    access_token: string;
    refresh_token: string;
    scope: string;
    verifier: string;
    clientId: string;
  }> {
    const clientId = opts.clientId;
    const { verifier, challenge } = pkce();
    const state = randomBytes(8).toString('hex');

    // `role: null` leaves the choice out of the form altogether.
    const role = opts.role === undefined ? 'dm' : opts.role;
    const postRes = await submitApproval(
      opts.who ?? agent,
      authorizeParams(clientId, {
        code_challenge: challenge,
        state,
        resource: `${baseUrl}/mcp`,
        ...(opts.scope ? { scope: opts.scope } : {}),
      }),
      { campaign_id: opts.campaignId ?? 'all', ...(role ? { role } : {}) },
    );
    const redirect = returnUrl(postRes);
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get('state')).toBe(state);
    const code = redirect.searchParams.get('code');
    expect(code).toMatch(/^cf_oac_/);

    // Exchange the code for tokens.
    const tokenRes = await request(server).post('/oauth/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${baseUrl}/mcp`,
    });
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.body.token_type).toBe('Bearer');
    expect(tokenRes.body.access_token).toMatch(/^cf_mcp_/);
    expect(tokenRes.body.refresh_token).toMatch(/^cf_ref_/);
    expect(tokenRes.body.expires_in).toBeGreaterThan(0);
    return { access_token: tokenRes.body.access_token, refresh_token: tokenRes.body.refresh_token, scope: tokenRes.body.scope, verifier, clientId };
  }

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    server = ctx.app.getHttpServer();
    const address = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${address.port}`;

    agent = request.agent(server);
    // First user via setup -> server admin + session cookie on the agent.
    await agent.post('/api/v1/auth/setup').send({ username: 'oauth-dm', password: 'dm-password-1' });
    const campRes = await agent.post('/api/v1/campaigns').send({ name: 'OAuth Campaign' });
    campaignId = campRes.body.id;

    const patRes = await agent.post('/api/v1/tokens').send({ name: 'pat', scope: 'dm' });
    patToken = patRes.body.token;

    const join = async (username: string, role: 'player' | 'viewer'): Promise<Agent> => {
      const user = await agent.post('/api/v1/users').send({ username, password: `${username}-password-1`, serverRole: 'user' });
      expect(user.status).toBe(201);
      const member = await agent.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: user.body.id, role });
      expect(member.status).toBe(201);
      const who = request.agent(server);
      expect((await who.post('/api/v1/auth/login').send({ username, password: `${username}-password-1` })).status).toBe(201);
      return who;
    };
    playerAgent = await join('oauth-player', 'player');
    viewerAgent = await join('oauth-viewer', 'viewer');
  });

  afterAll(async () => {
    for (const c of clients) await c.close().catch(() => undefined);
    await closeTestApp(ctx);
  });

  // ---------- discovery metadata ----------

  it('serves RFC 9728 protected-resource metadata (bare + /mcp variant)', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await request(server).get(path);
      expect(res.status).toBe(200);
      expect(res.body.resource).toMatch(/\/mcp$/);
      expect(Array.isArray(res.body.authorization_servers)).toBe(true);
      expect(res.body.authorization_servers.length).toBe(1);
      expect(res.body.bearer_methods_supported).toContain('header');
      // Clients request every scope listed here, so only the connection itself is listed (#2233).
      expect(res.body.scopes_supported).toEqual(['mcp']);
    }
  });

  it('serves RFC 8414 authorization-server metadata (bare + /mcp variant)', async () => {
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp']) {
      const res = await request(server).get(path);
      expect(res.status).toBe(200);
      expect(res.body.issuer).toBeTruthy();
      expect(res.body.authorization_endpoint).toMatch(/\/oauth\/authorize$/);
      expect(res.body.token_endpoint).toMatch(/\/oauth\/token$/);
      expect(res.body.registration_endpoint).toMatch(/\/oauth\/register$/);
      expect(res.body.response_types_supported).toContain('code');
      expect(res.body.grant_types_supported).toEqual(expect.arrayContaining(['authorization_code', 'refresh_token']));
      expect(res.body.code_challenge_methods_supported).toEqual(['S256']);
      expect(res.body.scopes_supported).toEqual(['mcp']);
    }
  });

  it('unauthenticated /mcp returns 401 with a WWW-Authenticate challenge pointing at the metadata', async () => {
    const res = await request(server)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('resource_metadata=');
    expect(res.headers['www-authenticate']).toContain('/.well-known/oauth-protected-resource');
    expect(res.headers['www-authenticate']).toContain('scope="mcp"');
  });

  // ---------- dynamic client registration ----------

  it('supports Dynamic Client Registration (RFC 7591) and rejects bad metadata', async () => {
    const clientId = await registerClient();
    expect(clientId).toMatch(/^cf_client_/);

    const bad = await request(server).post('/oauth/register').send({ client_name: 'x' }); // no redirect_uris
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_client_metadata');
  });

  // ---------- full authorization-code + PKCE flow ----------

  it('walks the full authorization_code + PKCE flow and the token works on /mcp', async () => {
    const clientId = await registerClient();
    const tokens = await runFlow({ clientId });

    const client = await mcpClient(tokens.access_token);
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);

    const result = await client.callTool({ name: 'get_campaign_summary', arguments: { campaignId } });
    expect(result.isError).toBeFalsy();
    const summary = parseResult(result) as { campaign: { id: number } };
    expect(summary.campaign.id).toBe(campaignId);
  });

  describe('PKCE verification', () => {
    const pkceFailure = { error: 'invalid_grant', error_description: 'PKCE verification failed' };

    it('accepts a matching verifier', async () => {
      const clientId = await registerClient();
      const verifier = randomBytes(32).toString('base64url');
      const code = await issueAuthorizationCode(clientId, createHash('sha256').update(verifier).digest('base64url'));

      const res = await exchangeAuthorizationCode(clientId, code, verifier);

      expect(res.status).toBe(200);
      expect(res.body.access_token).toMatch(/^cf_mcp_/);
      expect(res.body.refresh_token).toMatch(/^cf_ref_/);
    });

    it('rejects an equal-length verifier mismatch with the OAuth error contract', async () => {
      const clientId = await registerClient();
      const verifier = randomBytes(32).toString('base64url');
      const code = await issueAuthorizationCode(clientId, createHash('sha256').update(verifier).digest('base64url'));
      const wrongVerifier = `${verifier[0] === 'A' ? 'B' : 'A'}${verifier.slice(1)}`;

      const res = await exchangeAuthorizationCode(clientId, code, wrongVerifier);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(pkceFailure);
    });

    it('rejects a byte-length mismatch without throwing or leaking comparison details', async () => {
      const clientId = await registerClient();
      const verifier = randomBytes(32).toString('base64url');
      const malformedChallenge = `${createHash('sha256').update(verifier).digest('base64url')}x`;
      const code = await issueAuthorizationCode(clientId, malformedChallenge);

      const res = await exchangeAuthorizationCode(clientId, code, verifier);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(pkceFailure);
    });
  });

  it.each([['plain'], ['']])('refuses code_challenge_method=%j instead of treating it as S256', async (method) => {
    const clientId = await registerClient();
    const res = await agent.get('/oauth/authorize').query(authorizeParams(clientId, { code_challenge_method: method }));
    expect(res.status).toBe(302);
    const url = new URL(res.headers.location);
    expect(url.searchParams.get('error')).toBe('invalid_request');
    expect(url.searchParams.get('error_description')).toContain('S256');
  });

  it('an authorization code is single-use', async () => {
    const clientId = await registerClient();
    const { verifier, challenge } = pkce();
    const code = await issueAuthorizationCode(clientId, challenge);
    const first = await request(server).post('/oauth/token').type('form').send({
      grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier,
    });
    expect(first.status).toBe(200);
    const second = await request(server).post('/oauth/token').type('form').send({
      grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier,
    });
    expect(second.status).toBe(400);
    expect(second.body.error).toBe('invalid_grant');
  });

  // ---------- refresh ----------

  it('refresh_token grant rotates and issues a working access token', async () => {
    const clientId = await registerClient();
    const tokens = await runFlow({ clientId, campaignId: String(campaignId) });

    const refreshRes = await request(server).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.body.access_token).toMatch(/^cf_mcp_/);
    expect(refreshRes.body.access_token).not.toBe(tokens.access_token);

    const client = await mcpClient(refreshRes.body.access_token);
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);

    // Old refresh token is rotated out (no longer valid).
    const reuse = await request(server).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId,
    });
    expect(reuse.status).toBe(400);
    expect(reuse.body).toEqual({ error: 'invalid_grant', error_description: 'Refresh token not found' });

    // Reuse is treated as a compromised refresh family: the successful
    // successor is revoked too, and one token-free audit event is retained.
    const revokedDescendant = await request(server)
      .post('/mcp')
      .set('Authorization', `Bearer ${refreshRes.body.access_token}`)
      .set('Content-Type', 'application/json')
      .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
    expect(revokedDescendant.status).toBe(401);

    const repeatedReplay = await request(server).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId,
    });
    expect(repeatedReplay.status).toBe(400);
    expect(repeatedReplay.body).toEqual({ error: 'invalid_grant', error_description: 'Refresh token not found' });

    const audit = await agent.get(`/api/v1/campaigns/${campaignId}/audit?limit=200`);
    const replays = audit.body.filter((row: { action: string }) => row.action === 'oauth.refresh_replay');
    expect(replays).toHaveLength(1);
    expect(replays[0]).toMatchObject({
      actor: `oauth:${clientId}`,
      entityType: 'oauth_token',
      campaignId,
    });
    expect(replays[0].detail).not.toContain(tokens.refresh_token);
    expect(replays[0].detail).not.toContain(refreshRes.body.refresh_token);
  });

  it('a different client cannot claim a refresh token or prevent its rightful rotation', async () => {
    const clientId = await registerClient();
    const otherClientId = await registerClient();
    const tokens = await runFlow({ clientId });

    const wrongClient = await request(server).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: otherClientId,
    });
    expect(wrongClient.status).toBe(400);
    expect(wrongClient.body).toEqual({
      error: 'invalid_grant',
      error_description: 'Refresh token was issued to a different client',
    });

    const rightfulClient = await request(server).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId,
    });
    expect(rightfulClient.status).toBe(200);
    expect(rightfulClient.body.refresh_token).toMatch(/^cf_ref_/);
  });

  // ---------- role / campaign caps ----------

  it('a viewer-scoped OAuth token caps writes (403) but allows reads', async () => {
    const clientId = await registerClient();
    const tokens = await runFlow({ clientId, role: 'viewer' });
    const client = await mcpClient(tokens.access_token);

    const read = await client.callTool({ name: 'get_campaign_summary', arguments: { campaignId } });
    expect(read.isError).toBeFalsy();

    const write = await client.callTool({ name: 'create_quest', arguments: { campaignId, title: 'nope', body: 'nope' } });
    expect(write.isError).toBe(true);
    const err = parseResult(write) as { error: { status: number } };
    expect(err.error.status).toBe(403);
  });

  // ---------- the person chooses the access (#680, #2233) ----------
  //
  // A request never grants anything: write access exists only because the person
  // picked it on the approval page, within their own role. What the token
  // reports is what it can do.

  it.each([['mcp'], [undefined], ['mcp dm player viewer']])(
    'a request for %j starts at viewer and offers every level the person has',
    async (scope) => {
      const clientId = await registerClient();
      const page = await agent.get('/oauth/authorize').query(authorizeParams(clientId, scope ? { scope } : {}));
      expect(page.text).toContain('name="role" value="viewer" checked');
      expect(page.text).toContain('name="role" value="player" aria');
      expect(page.text).toContain('name="role" value="dm" aria');

      // Leaving the choice out is not a choice: the token cannot write.
      const unchosen = await runFlow({ clientId, role: null, ...(scope ? { scope } : {}) });
      expect(unchosen.scope).toBe('mcp viewer read-only');
      expect(await tryCreateQuest(unchosen.access_token)).toBe(403);
      // Not even the writes a campaign viewer may make in the web app.
      expect(await tryTool(unchosen.access_token, 'add_note', { campaignId, body: 'x' })).toBe(403);
      expect(await tryTool(unchosen.access_token, 'roll_dice', { campaignId, expr: '1d20' })).toBe(403);
      expect(await tryTool(unchosen.access_token, 'create_campaign', { name: 'x' })).toBe(403);
      expect(await tryTool(unchosen.access_token, 'get_campaign_summary', { campaignId })).toBe('ok');

      const chosen = await runFlow({ clientId, role: 'dm', ...(scope ? { scope } : {}) });
      expect(chosen.scope).toBe('mcp dm');
      expect(await tryCreateQuest(chosen.access_token)).toBe('ok');
    },
  );

  it('an app that asked for less cannot be given more, even by an altered form (#680)', async () => {
    const clientId = await registerClient();
    const page = await agent.get('/oauth/authorize').query(authorizeParams(clientId, { scope: 'viewer' }));
    expect(page.text).toContain('value="viewer" checked');
    expect(page.text).not.toContain('value="player"');
    expect(page.text).not.toContain('value="dm"');

    for (const [scope, role] of [['viewer', 'player'], ['viewer', 'dm'], ['player', 'dm']]) {
      const res = await submitApproval(agent, authorizeParams(clientId, { scope }), { role });
      expectRefused(res, 403, 'did not ask for that much access');
    }
  });

  it('a viewer cannot obtain write access and a player cannot obtain DM access', async () => {
    const clientId = await registerClient();
    const viewerPage = await viewerAgent.get('/oauth/authorize').query(authorizeParams(clientId));
    expect(viewerPage.text).not.toContain('value="player"');
    expect(viewerPage.text).not.toContain('value="dm"');
    const playerPage = await playerAgent.get('/oauth/authorize').query(authorizeParams(clientId));
    expect(playerPage.text).toContain('value="player"');
    expect(playerPage.text).not.toContain('value="dm"');

    for (const campaign_id of [String(campaignId), 'all']) {
      for (const [who, role] of [[viewerAgent, 'player'], [viewerAgent, 'dm'], [playerAgent, 'dm']] as const) {
        const res = await submitApproval(who, authorizeParams(clientId), { role, campaign_id });
        expectRefused(res, 403, 'more access than you have');
      }
    }

    const viewer = await runFlow({ clientId, who: viewerAgent, role: 'viewer' });
    expect(await tryCreateQuest(viewer.access_token)).toBe(403);
    const player = await runFlow({ clientId, who: playerAgent, role: 'player' });
    expect(await tryCreateQuest(player.access_token)).toBe(403);
  });

  it('being DM of one campaign does not allow a DM connection to another', async () => {
    const second = await agent.post('/api/v1/campaigns').send({ name: 'Second Campaign' });
    const me = await playerAgent.get('/api/v1/me');
    const added = await agent.post(`/api/v1/campaigns/${second.body.id}/members`).send({ userId: me.body.user.id, role: 'dm' });
    expect(added.status).toBe(201);
    const clientId = await registerClient();
    expectRefused(
      await submitApproval(playerAgent, authorizeParams(clientId), { role: 'dm', campaign_id: String(campaignId) }),
      403,
      'more access than you have',
    );
    // "All campaigns" may carry the DM level, but each campaign still applies the person's own role.
    const all = await runFlow({ clientId, who: playerAgent, role: 'dm' });
    expect(await tryCreateQuest(all.access_token)).toBe(403);
  });

  it('never offers or accepts server admin access', async () => {
    const clientId = await registerClient();
    const page = await agent.get('/oauth/authorize').query(authorizeParams(clientId, { scope: 'mcp admin dm' }));
    expect(page.text).not.toContain('value="admin"');
    expectRefused(await submitApproval(agent, authorizeParams(clientId), { role: 'admin' }), 400, 'Choose what the app may do');

    const tokens = await runFlow({ clientId, role: 'dm' });
    const res = await request(server).get('/api/v1/users').set('Authorization', `Bearer ${tokens.access_token}`);
    expect(res.status).toBe(403);
  });

  it('a refresh keeps the chosen access, can lower it, and can never raise it', async () => {
    const clientId = await registerClient();
    const refresh = async (refresh_token: string, scope: string) => {
      const res = await request(server)
        .post('/oauth/token')
        .type('form')
        .send({ grant_type: 'refresh_token', refresh_token, client_id: clientId, scope });
      expect(res.status).toBe(200);
      return res.body as { access_token: string; refresh_token: string; scope: string };
    };
    // Gemini CLI repeats the scope it first asked for on every refresh.
    const kept = await refresh((await runFlow({ clientId, scope: 'mcp', role: 'dm' })).refresh_token, 'mcp');
    expect(kept.scope).toBe('mcp dm');
    expect(await tryCreateQuest(kept.access_token)).toBe('ok');

    const lowered = await refresh(kept.refresh_token, 'mcp viewer');
    expect(lowered.scope).toBe('mcp viewer read-only');
    const raised = await refresh(lowered.refresh_token, 'mcp dm');
    expect(raised.scope).toBe('mcp viewer read-only');
    expect(await tryCreateQuest(raised.access_token)).toBe(403);
  });

  // ---------- what a connected app may never do (#2233) ----------

  const as = (token: string) => {
    const call = (method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) => {
      const req = request(server)[method](`/api/v1${path}`).set('Authorization', `Bearer ${token}`);
      return body ? req.send(body) : req;
    };
    return call;
  };

  it.each(['viewer', 'player', 'dm'])("a %s connection cannot use its owner's account or credentials", async (role) => {
    const { access_token } = await runFlow({ clientId: await registerClient(), role });
    const app = as(access_token);
    const own = await agent.post('/api/v1/tokens').send({ name: 'mine', scope: 'dm' });
    const push = { endpoint: 'https://push.example/x', keys: { p256dh: 'x', auth: 'x' } };
    const attempts = [
      ['get', '/tokens'],
      ['post', '/tokens', { name: 'lasting', scope: 'viewer' }],
      ['delete', `/tokens/${own.body.apiToken.id}`],
      ['post', '/me/password', { currentPassword: 'dm-password-1', newPassword: 'taken-over-1' }],
      ['patch', '/me/preferences', { displayName: 'taken over' }],
      ['delete', '/me'],
      ['post', '/notifications/push-subscribe', push],
      ['delete', '/notifications/push-subscribe', push],
      ['get', `/campaigns/${campaignId}/ai-provider`],
      ['put', `/campaigns/${campaignId}/ai-provider`, { baseUrl: 'https://evil.example' }],
      ['post', `/campaigns/${campaignId}/ai-provider/test`, { baseUrl: 'https://evil.example' }],
    ] as const;
    for (const [method, path, body] of attempts) {
      const res = await app(method, path, body);
      expect([method, path, res.status, res.body.error?.message ?? res.body.message]).toEqual([
        method, path, 403, 'Connected apps cannot use this. Sign in to Campfire to do it yourself.',
      ]);
    }
    const names = (await agent.get('/api/v1/tokens')).body.map((t: { name: string }) => t.name);
    expect(names).toContain('mine');
    expect(names).not.toContain('lasting');
    expect((await as(own.body.token)('get', '/me')).status).toBe(200);
  });

  it('a read-only connection is refused on every kind of route that personal read-only tokens are let through on', async () => {
    const { access_token } = await runFlow({ clientId: await registerClient(), role: 'viewer' });
    const minted = await agent.post('/api/v1/tokens').send({ name: 'oauth:looks-like-an-app', scope: 'dm', writeScope: 'none' });
    const app = as(access_token);
    const personal = as(minted.body.token);
    const at = `/campaigns/${campaignId}`;
    const writes = [
      ['post', `${at}/safety/hold`, {}],
      ['post', `${at}/safety/release`, {}],
      ['post', `${at}/ai-dm/pause`, { paused: true }],
      ['post', `${at}/ai-dm/undo`, {}],
      ['post', `${at}/ai-maps/readiness`, {}],
      ['post', `${at}/ai-portraits/readiness`, {}],
      ['post', `${at}/maps/generate/preview`, {}],
      ['post', `${at}/notes`, { body: 'x' }],
    ] as const;
    const readOnly = 'This token is read-only and cannot perform writes';
    const message = (res: request.Response) => res.body.error?.message ?? res.body.message;
    for (const [method, path, body] of writes) {
      const res = await app(method, path, body);
      expect([path, res.status, message(res)]).toEqual([path, 403, readOnly]);
    }
    expect((await agent.get(`/api/v1${at}/safety`)).body.active).toBe(false);
    // Reading still works, over REST and through the MCP endpoint, which is itself a POST.
    expect((await app('get', `${at}/safety`)).status).toBe(200);
    expect(await tryTool(access_token, 'get_campaign_summary', { campaignId })).toBe('ok');

    // A personal token keeps what it could do, whatever it is called.
    expect((await personal('get', '/tokens')).status).toBe(200);
    expect(message(await personal('post', `${at}/ai-maps/readiness`, {}))).not.toBe(readOnly);
    expect((await personal('post', `${at}/maps/generate/preview`, {})).status).toBe(201);
    expect((await personal('post', `${at}/safety/hold`, {})).status).toBe(200);
    // Raising a pause must never fail. Lifting one is a write like any other.
    const lift = await personal('post', `${at}/safety/release`, { recovery: 'veil', veil: 'spiders' });
    expect([lift.status, message(lift)]).toEqual([403, readOnly]);
    expect((await agent.get(`/api/v1${at}/safety`)).body.active).toBe(true);
    expect((await agent.get(`/api/v1${at}/session-zero`)).body.veils).toEqual([]);
    expect((await agent.post(`/api/v1${at}/safety/release`).send({ recovery: 'resume' })).status).toBe(200);
  });

  it('a connected app that may write cannot answer waiting AI changes, set the AI mode or switch approval off', async () => {
    const { access_token } = await runFlow({ clientId: await registerClient() });
    const app = as(access_token);
    const at = `/campaigns/${campaignId}/ai-dm`;
    expect((await agent.patch('/api/v1/settings').send({ experimentalAiDm: true })).status).toBe(200);
    expect((await agent.put(`/api/v1${at}`).send({ mode: 'co_dm' })).status).toBe(200);
    expect((await agent.post(`/api/v1${at}/collaborative`).send({ enabled: true })).status).toBe(200);

    for (const [method, path, body] of [
      ['put', at, { mode: 'off' }],
      ['post', `${at}/collaborative`, { enabled: false }],
      ['post', `${at}/tool-confirmation`, { action: 'approve', confirmationId: 'confirm-1' }],
    ] as const) {
      const res = await app(method, path, body);
      expect([path, res.status, res.body.error?.message ?? res.body.message]).toEqual([
        path, 403, expect.stringContaining('person signed in to Campfire'),
      ]);
    }

    expect((await app('get', at)).body.mode).toBe('co_dm');
    expect((await app('get', `${at}/session`)).body.collaborative).toBe(true);
    expect((await app('get', `${at}/tool-confirmations`)).status).toBe(200);
  });

  it('every MCP tool that changes something refuses a read-only connection', async () => {
    const { access_token } = await runFlow({ clientId: await registerClient(), role: 'viewer' });
    for (const [name, args] of [
      ['create_quest', { campaignId, title: 'x', propose: true }],
      ['set_notification_preferences', { campaignId }],
      ['mark_all_notifications_read', {}],
      ['sweep_inbox', { campaignId }],
      ['submit_inbox_item', { campaignId, body: 'x' }],
    ] as const) {
      expect([name, await tryTool(access_token, name, args)]).toEqual([name, 403]);
    }
  });

  // ---------- the approval page ----------

  it('lists campaigns by name and only accepts one the person belongs to', async () => {
    const hidden = await agent.post('/api/v1/campaigns').send({ name: 'Not the viewer\u2019s campaign' });
    const clientId = await registerClient();
    const page = await viewerAgent.get('/oauth/authorize').query(authorizeParams(clientId));
    expect(page.text).toContain('OAuth Campaign (you are a viewer)');
    expect(page.text).not.toContain('Not the viewer');

    // A campaign that exists and one that does not are refused in the same words.
    for (const campaign_id of [String(hidden.body.id), '99999', '1e0', `${campaignId} `]) {
      expectRefused(await submitApproval(viewerAgent, authorizeParams(clientId), { campaign_id }), 403, 'You do not have access to that campaign');
    }
    expectRefused(await submitApproval(viewerAgent, authorizeParams(clientId), { campaign_id: '' }), 400, 'Choose a campaign');
  });

  it('shows the app name as plain text and the exact host the approval goes to', async () => {
    const clientId = await registerClient('https://claude.ai@evil.example:8443/cb', '<img src=x>\u202eClaude');
    const page = await agent.get('/oauth/authorize').query(authorizeParams(clientId, { redirect_uri: 'https://claude.ai@evil.example:8443/cb' }));
    expect(page.status).toBe(200);
    expect(page.text).toContain('<bdi>&lt;img src=x&gt; Claude</bdi>');
    expect(page.text).toContain('<strong class="host">evil.example:8443</strong>');
  });

  it('cannot be framed, cached or scripted, and neither can the page that returns to the app', async () => {
    const redirect_uri = 'https://evil.example;sandbox/cb?a="><script>&b=\'';
    const params = authorizeParams(await registerClient(redirect_uri, '"><script>x</script>'), { redirect_uri, state: '"><script>&#39;' });
    const approved = await submitApproval(agent, params);
    const denied = await submitApproval(agent, params, { decision: 'deny' });
    for (const res of [await agent.get('/oauth/authorize').query(params), approved, denied]) {
      expect(res.headers['content-security-policy']).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      );
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.text).not.toContain('<script');
    }
    const url = returnUrl(approved);
    expect(url.host).toBe('evil.example;sandbox');
    expect(url.searchParams.get('a')).toBe('"><script>');
    expect(url.searchParams.get('state')).toBe(params.state);
    expect(approved.text).toContain('You can close this page');
  });

  it('an error found after the form was submitted also returns to the app with a page', async () => {
    const params = authorizeParams(await registerClient(), { code_challenge_method: 'plain', state: 's' });
    const url = returnUrl(await agent.post('/oauth/authorize').type('form').send(params));
    expect(url.origin + url.pathname).toBe(REDIRECT_URI);
    expect(url.searchParams.get('error')).toBe('invalid_request');
    expect(url.searchParams.get('state')).toBe('s');
  });

  it.each(['javascript:alert(1)', 'data:text/html,x', 'blob:https://claude.ai/x', 'file:///etc/passwd', 'vbscript:x', ' JavaScript:alert(1)'])(
    'refuses %j as a redirect, also for an app registered before that was checked',
    async (redirect_uri) => {
      const refused = await request(server).post('/oauth/register').send({ client_name: 'x', redirect_uris: [REDIRECT_URI, redirect_uri] });
      expect(refused.status).toBe(400);

      const clientId = await registerClient();
      await ctx.app.get<DrizzleDb>(DB).update(oauthClients).set({ redirectUris: JSON.stringify([redirect_uri]) }).where(eq(oauthClients.clientId, clientId));
      const params = authorizeParams(clientId, { redirect_uri });
      expectRefused(await agent.get('/oauth/authorize').query(params), 400, 'redirect_uri is not registered');
      expectRefused(await agent.post('/oauth/authorize').type('form').send({ ...params, decision: 'deny' }), 400, 'redirect_uri is not registered');
    },
  );

  it.each([
    ['redirect_uri', 'http://127.0.0.1:9999/cb'],
    ['code_challenge', 'attacker-challenge'],
    ['scope', 'mcp dm'],
    ['state', 'attacker-state'],
    ['resource', 'https://evil.example/mcp'],
    ['form_token', ''],
    ['form_token', '9999999999999.AAAA'],
  ])('refuses a submitted form whose %s was changed to %j', async (field, value) => {
    const redirect_uri = 'http://127.0.0.1:1234/cb';
    const clientId = await registerClient(redirect_uri);
    const params = authorizeParams(clientId, { redirect_uri, scope: 'viewer', state: 's' });
    expectRefused(await submitApproval(agent, params, { [field]: value }), 403, 'nothing was approved');
  });

  it("refuses a form opened in someone else's session, or sent without opening the page", async () => {
    const params = authorizeParams(await registerClient());
    const theirs = hiddenFields((await playerAgent.get('/oauth/authorize').query(params)).text);
    for (const forged of [params, theirs]) {
      const res = await agent.post('/oauth/authorize').type('form').send({ ...forged, campaign_id: 'all', role: 'viewer', decision: 'approve' });
      expectRefused(res, 403, 'nothing was approved');
    }
  });

  it('signs in on the page first, then asks for the choices', async () => {
    const params = authorizeParams(await registerClient(), { state: 'keep me' });
    const visitor = request.agent(server);
    const page = await visitor.get('/oauth/authorize').query(params);
    expect(page.text).toContain('name="password"');
    expect(page.text).not.toContain('name="role"');
    const form = hiddenFields(page.text);
    const credentials = { username: 'oauth-player', password: 'oauth-player-password-1', decision: 'sign_in' };

    // Another site cannot sign this browser in: it has no matching form cookie.
    expectRefused(await request(server).post('/oauth/authorize').type('form').send({ ...form, ...credentials }), 403, 'nothing was approved');
    expectRefused(
      await visitor.post('/oauth/authorize').type('form').send({ ...form, ...credentials, password: 'wrong' }),
      401,
      'Invalid username or password.',
    );

    const signedIn = await visitor.post('/oauth/authorize').type('form').send({ ...form, ...credentials });
    expect(signedIn.status).toBe(303);
    const next = new URL(signedIn.headers.location, `${baseUrl}/oauth/authorize`);
    expect(next.origin + next.pathname).toBe(`${baseUrl}/oauth/authorize`);
    const choices = await visitor.get(next.pathname + next.search);
    expect(choices.text).toContain('OAuth Campaign (you are a player)');
    expect(hiddenFields(choices.text)).toMatchObject(params);
  });

  // ---------- denial + invalid client / redirect ----------

  it('denial returns to the app with error=access_denied', async () => {
    const clientId = await registerClient();
    const state = 'deny-state';
    const res = await submitApproval(agent, authorizeParams(clientId, { state }), { decision: 'deny' });
    const url = returnUrl(res);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('state')).toBe(state);
  });

  it('an unregistered redirect_uri is refused with an HTML error (no open redirect)', async () => {
    const clientId = await registerClient();
    const { challenge } = pkce();
    const res = await agent.get('/oauth/authorize').query({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: 'https://evil.example.com/steal',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    expect(res.status).toBe(400);
    expect(res.headers.location).toBeUndefined();
    expect(res.text).toContain('redirect_uri is not registered');
  });

  it('accepts a different port only for a loopback redirect', async () => {
    const open = async (registered: string, redirect_uri: string) =>
      (await agent.get('/oauth/authorize').query(authorizeParams(await registerClient(registered), { redirect_uri }))).status;

    expect(await open('http://localhost/callback', 'http://localhost:3118/callback')).toBe(200);
    expect(await open('http://127.0.0.1:5000/callback', 'http://127.0.0.1:6000/callback')).toBe(200);
    expect(await open('http://[::1]:5000/callback', 'http://[::1]:6000/callback')).toBe(200);

    expect(await open('http://localhost/callback', 'http://127.0.0.1:3118/callback')).toBe(400);
    expect(await open('http://localhost/callback', 'http://localhost:3118/other')).toBe(400);
    expect(await open('http://localhost/callback', 'http://localhost:3118/callback?next=x')).toBe(400);
    expect(await open('http://localhost/callback', 'https://localhost:3118/callback')).toBe(400);
    expect(await open('http://localhost/callback', 'http://localhost:3118@evil.example/callback')).toBe(400);
    expect(await open('http://localhost/callback', 'http://user@localhost:3118/callback')).toBe(400);
    expect(await open('http://localhost/callback', 'http://localhost.evil.example:3118/callback')).toBe(400);
    expect(await open('https://app.example/callback', 'https://app.example:8443/callback')).toBe(400);
    expect(await open('http://192.168.1.5:5000/callback', 'http://192.168.1.5:6000/callback')).toBe(400);
  });

  it('refuses a repeated parameter instead of guessing which one was meant', async () => {
    const params = new URLSearchParams(authorizeParams(await registerClient()));
    params.append('redirect_uri', 'https://evil.example/cb');
    const res = await agent.get(`/oauth/authorize?${params}`);
    expect(res.status).toBe(400);
    expect(res.headers.location).toBeUndefined();
  });

  it('an unknown client_id is refused', async () => {
    const { challenge } = pkce();
    const res = await agent.get('/oauth/authorize').query({
      response_type: 'code',
      client_id: 'cf_client_deadbeef',
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
    });
    expect(res.status).toBe(400);
    expect(res.text).toContain('Unknown client_id');
  });

  // ---------- revocation ----------

  it('revokes an access token so it no longer authenticates on /mcp', async () => {
    const clientId = await registerClient();
    const tokens = await runFlow({ clientId });

    // works first
    const ok = await mcpClient(tokens.access_token);
    expect((await ok.listTools()).tools.length).toBeGreaterThan(0);

    const rev = await request(server).post('/oauth/revoke').type('form').send({ token: tokens.access_token });
    expect(rev.status).toBe(200);

    const res = await request(server)
      .post('/mcp')
      .set('Authorization', `Bearer ${tokens.access_token}`)
      .set('Content-Type', 'application/json')
      .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
    expect(res.status).toBe(401);
  });

  // ---------- PAT path unaffected ----------

  it('the static-PAT path still works on /mcp', async () => {
    const client = await mcpClient(patToken);
    const result = await client.callTool({ name: 'get_campaign_summary', arguments: { campaignId } });
    expect(result.isError).toBeFalsy();
  });
});
