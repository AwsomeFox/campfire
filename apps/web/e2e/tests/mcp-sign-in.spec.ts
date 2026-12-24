/**
 * Connecting an outside AI app to Campfire over MCP, end to end in a real
 * browser (issue #2233).
 *
 * Two faults here were invisible to the server suite, which drives the same
 * endpoints without a browser:
 *  - once Campfire's service worker was installed it answered the approval page
 *    with the web app's shell, which showed "Page not found";
 *  - the page's own Content-Security-Policy made Chrome drop the redirect that
 *    carries the approval back to the app, so Approve did nothing. That policy
 *    covers every later redirect too, and some apps' callbacks redirect on to
 *    another address (https://vscode.dev/redirect goes to vscode://).
 *
 * The test plays the app: it discovers the server from the 401, registers,
 * listens on a loopback port for the callback and exchanges the code.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { CREDS, NPC_SECRET } from '../global-setup';
import { seed, stateFor } from './seed';

let callback: Server;
let redirectUri: string;
/** Another origin that the /hop callback sends the browser on to. */
let landingUri: string;
const received: string[] = [];

test.beforeAll(async () => {
  callback = createServer((req, res) => {
    const url = new URL(req.url!, redirectUri);
    received.push(url.pathname);
    const onward = { '/hop': landingUri, '/hop-to-app': 'campfire-test-app://callback' }[url.pathname];
    if (onward) {
      res.writeHead(307, { location: onward + url.search }).end();
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end('<h1>Back in the app</h1>');
  });
  await new Promise<void>((resolve) => callback.listen(0, '127.0.0.1', resolve));
  const { port } = callback.address() as AddressInfo;
  redirectUri = `http://127.0.0.1:${port}/callback`;
  landingUri = `http://localhost:${port}/landed`;
});

test.afterAll(async () => {
  await new Promise((resolve) => callback.close(resolve));
});

const MCP_HEADERS = { accept: 'application/json, text/event-stream' };

interface Connection {
  url: string;
  finish: () => Promise<{ access_token: string; scope: string }>;
}

/** What an MCP client does up to opening the browser, and after it comes back. */
async function startConnecting(
  request: APIRequestContext,
  page: Page,
  { path = '/callback', landsOn = redirectUri } = {},
): Promise<Connection> {
  const appRedirect = new URL(path, redirectUri).href;
  const refused = await request.post('/mcp', { headers: MCP_HEADERS, data: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  expect(refused.status()).toBe(401);
  const challenge = refused.headers()['www-authenticate'];
  const field = (name: string) => new RegExp(`${name}="([^"]+)"`).exec(challenge)![1];
  const resource = await (await request.get(field('resource_metadata'))).json();
  const metadata = await (await request.get(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();

  // Registered without the port, as Claude Code does: only the port may differ later.
  const registered = await request.post(metadata.registration_endpoint, {
    data: { client_name: 'Lantern AI', redirect_uris: [`http://127.0.0.1${path}`], token_endpoint_auth_method: 'none' },
  });
  const { client_id } = await registered.json();
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(8).toString('hex');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: appRedirect,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state,
    scope: field('scope'),
    resource: resource.resource,
  });

  return {
    url: `${metadata.authorization_endpoint}?${query}`,
    finish: async () => {
      await expect(page.getByRole('heading', { name: 'Back in the app' })).toBeVisible();
      const returned = new URL(page.url());
      expect(returned.origin + returned.pathname).toBe(landsOn);
      expect(returned.searchParams.get('state')).toBe(state);
      const exchanged = await request.post(metadata.token_endpoint, {
        form: {
          grant_type: 'authorization_code',
          code: returned.searchParams.get('code')!,
          redirect_uri: appRedirect,
          client_id,
          code_verifier: verifier,
        },
      });
      expect(exchanged.status()).toBe(200);
      return exchanged.json();
    },
  };
}

async function readNpcOverMcp(request: APIRequestContext, token: string): Promise<string> {
  const res = await request.post('/mcp', {
    headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_npc', arguments: { npcId: seed().npcId } } },
  });
  expect(res.status()).toBe(200);
  const { result } = await res.json();
  expect(result.isError, result.content[0].text).toBeFalsy();
  return result.content[0].text;
}

test.describe('signed in, with the app installed', () => {
  test.use({ storageState: stateFor('dm') });

  test('a DM approves an app and it connects with the access they chose', async ({ page, playwright, baseURL }) => {
    // A separate cookie jar: the app must not benefit from the person's session.
    const app = await playwright.request.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
    await page.goto('/');
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await page.reload();
    expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);

    const connection = await startConnecting(app, page);
    await page.goto(connection.url);
    await expect(page.getByRole('heading', { name: 'Connect to Campfire' })).toBeVisible();
    await expect(page.getByText('An app calling itself Lantern AI')).toBeVisible();
    await expect(page.getByText(new URL(redirectUri).host, { exact: true })).toBeVisible();

    await expect(page.getByRole('radio', { name: 'View only' })).toBeChecked();
    await page.getByRole('radio', { name: 'DM', exact: true }).check();
    await page.getByLabel('Campaign', { exact: true }).selectOption(String(seed().campaignId));
    await page.getByRole('button', { name: 'Approve' }).click();

    const token = await connection.finish();
    expect(token.scope).toBe('mcp dm');
    expect(await readNpcOverMcp(app, token.access_token)).toContain(NPC_SECRET);
    await app.dispose();
  });
});

test('someone who is signed out can sign in on the page, and leaving the level alone only lets the app read', async ({ page, playwright, baseURL }) => {
  const app = await playwright.request.newContext({ baseURL });
  const connection = await startConnecting(app, page);
  await page.goto(connection.url);
  await page.getByLabel('Username').fill(CREDS.dm.username);
  await page.getByLabel('Password').fill(CREDS.dm.password);
  await page.getByRole('button', { name: 'Sign in' }).click();

  await page.getByLabel('Campaign', { exact: true }).selectOption(String(seed().campaignId));
  await page.getByRole('button', { name: 'Approve' }).click();

  const token = await connection.finish();
  expect(token.scope).toBe('mcp viewer read-only');
  expect(await readNpcOverMcp(app, token.access_token)).not.toContain(NPC_SECRET);
  await app.dispose();
});

test.describe('an app whose callback sends the browser on to another address', () => {
  test.use({ storageState: stateFor('dm') });

  test('gets there, and the page explains itself when nothing opens', async ({ page, playwright, baseURL }) => {
    const app = await playwright.request.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
    const blocked: string[] = [];
    page.on('console', (message) => {
      if (message.text().includes('Content Security Policy')) blocked.push(message.text());
    });
    const approve = async (connection: Connection) => {
      await page.goto(connection.url);
      await page.getByLabel('Campaign', { exact: true }).selectOption(String(seed().campaignId));
      await page.getByRole('button', { name: 'Approve' }).click();
    };

    const connection = await startConnecting(app, page, { path: '/hop', landsOn: landingUri });
    await approve(connection);
    expect((await connection.finish()).scope).toBe('mcp viewer read-only');

    // Nothing here opens campfire-test-app: links, so the person stays on a page that says what to do.
    await approve(await startConnecting(app, page, { path: '/hop-to-app' }));
    await expect(page.getByRole('heading', { name: 'Access approved' })).toBeVisible();
    await expect(page.getByText('You can close this page')).toBeVisible();
    await expect.poll(() => received.filter((path) => path === '/hop-to-app').length).toBe(1);
    await page.getByRole('link', { name: 'try again' }).click();
    await expect.poll(() => received.filter((path) => path === '/hop-to-app').length).toBe(2);
    expect(blocked).toEqual([]);
    await app.dispose();
  });
});

test('Deny works without signing in and tells the app', async ({ page, playwright, baseURL }) => {
  const app = await playwright.request.newContext({ baseURL });
  const connection = await startConnecting(app, page);
  await page.goto(connection.url);
  await page.getByRole('button', { name: 'Deny' }).click();
  await expect(page.getByRole('heading', { name: 'Back in the app' })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('error')).toBe('access_denied');
  await app.dispose();
});
