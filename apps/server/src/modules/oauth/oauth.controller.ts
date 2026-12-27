import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BadRequestException, Body, Controller, Get, HttpException, Post, Query, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { Role } from '@campfire/schema';
import { Public } from '../../common/decorators/public.decorator';
import { joinPublicBase, resolveCookieSecure } from '../../common/security-config';
import { AUTH_THROTTLE_LIMIT, AUTH_THROTTLE_TTL_MS, THROTTLE_AUTH } from '../../common/throttle.constants';
import { maxRole, minRole, roleAtLeast, type RequestUser } from '../../common/user.types';
import { AuthService } from '../auth/auth.service';
import { SESSION_COOKIE_NAME } from '../auth/auth.constants';
import { sessionCookieOptions } from '../auth/session-cookie';
import {
  OAuthService,
  MCP_SCOPE,
  grantedScope,
  isLoopbackRedirect,
  requestedRoleCeiling,
  type ClientRow,
  type GrantableCampaign,
} from './oauth.service';

/**
 * Absolute base URL of this server, used to build spec-required absolute
 * metadata URLs (issuer, endpoints, resource). Honors X-Forwarded-Proto/Host
 * (trust proxy is configured in main.ts) so it is correct behind Traefik, and
 * can be pinned explicitly via MCP_OAUTH_ISSUER for unusual deployments.
 */
function baseUrl(req: Request): string {
  const override = process.env.MCP_OAUTH_ISSUER?.trim();
  if (override) return override.replace(/\/+$/, '');
  const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() || req.protocol;
  const host = req.get('host');
  return `${proto}://${host}`;
}

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Build a redirect back to the client with an OAuth error (used only for a valid, registered redirect_uri). */
function errorRedirect(redirectUri: string, error: string, description: string, state?: string): string {
  const u = new URL(redirectUri);
  u.searchParams.set('error', error);
  u.searchParams.set('error_description', description);
  if (state) u.searchParams.set('state', state);
  return u.toString();
}

/**
 * RFC 9728 Protected Resource Metadata + RFC 8414 Authorization Server Metadata.
 * Served at the application root (outside the /api/v1 prefix — see the
 * setGlobalPrefix exclude list in main.ts / test-app.ts). MCP clients probe both
 * the bare well-known path and the `/mcp`-suffixed variant (RFC 9728 §3.1), so
 * we answer both.
 */
@ApiExcludeController()
@Controller()
export class OAuthMetadataController {
  @Public()
  @Get(['.well-known/oauth-protected-resource', '.well-known/oauth-protected-resource/mcp'])
  protectedResource(@Req() req: Request): Record<string, unknown> {
    const base = baseUrl(req);
    return {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      scopes_supported: [MCP_SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'Campfire MCP',
      resource_documentation: `${base}/api/docs`,
    };
  }

  @Public()
  @Get(['.well-known/oauth-authorization-server', '.well-known/oauth-authorization-server/mcp'])
  authorizationServer(@Req() req: Request): Record<string, unknown> {
    const base = baseUrl(req);
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: [MCP_SCOPE],
      service_documentation: `${base}/api/docs`,
    };
  }
}

const AUTHORIZE_PARAMS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
  'resource',
] as const;

type AuthorizeParams = Partial<Record<(typeof AUTHORIZE_PARAMS)[number], string>>;

/** Reads the OAuth parameters. Returns null when one is repeated or is not plain text. */
function readAuthorizeParams(input: Record<string, unknown>): AuthorizeParams | null {
  const params: AuthorizeParams = {};
  for (const name of AUTHORIZE_PARAMS) {
    const value = input[name];
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string') return null;
    params[name] = value;
  }
  return params;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** How long an open approval page can still be submitted. */
const FORM_TTL_MS = 60 * 60 * 1000;
/** Ties the sign-in form to one browser before there is a session to tie it to. */
const FORM_COOKIE_NAME = 'campfire_oauth_form';
const ALL_CAMPAIGNS = 'all';

interface Session {
  user: RequestUser;
  token: string;
}

/** An app picks its own name: drop control and text-direction characters, and keep it short. */
function displayClientName(client: ClientRow): string {
  const name = client.clientName.replace(/[\p{C}\p{Z}]+/gu, ' ').trim();
  return Array.from(name).slice(0, 80).join('') || client.clientId;
}

interface TokenBody {
  grant_type?: string;
  code?: string;
  redirect_uri?: string;
  code_verifier?: string;
  refresh_token?: string;
  client_id?: string;
  client_secret?: string;
  scope?: string;
  resource?: string;
}

interface AuthorizeRequest {
  client: ClientRow;
  params: AuthorizeParams;
  /** `params.redirect_uri`, checked against the client's registration. */
  redirectUri: string;
}

const ROLE_LABEL: Record<Role, string> = { viewer: 'View only', player: 'Player', dm: 'DM' };
const ROLE_IN_CAMPAIGN: Record<Role, string> = { viewer: 'a viewer', player: 'a player', dm: 'the DM' };
const ROLE_HELP: Record<Role, string> = {
  viewer: 'Read what a viewer can see, without DM secrets. It cannot change anything.',
  player: 'Also make the changes a player can make, such as to your own characters.',
  dm: 'Also read DM secrets and change anything in the campaign. Changes apply straight away, but where a DM approves every change of the AI, it can only send suggestions.',
};

/**
 * OAuth 2.1 authorization-server endpoints for the MCP connector flow (issue
 * #37): Dynamic Client Registration, the human-facing authorize (login +
 * consent) page, the token endpoint (authorization_code + refresh_token grants,
 * PKCE-enforced) and revocation. All @Public and mounted at the root (see the
 * setGlobalPrefix exclude list). The PAT path on /mcp is unaffected.
 */
@ApiExcludeController()
@Controller('oauth')
export class OAuthController {
  constructor(
    private readonly oauth: OAuthService,
    private readonly auth: AuthService,
  ) {}

  /** Signs approval forms. Per process: a page left open across a restart just has to be confirmed again. */
  private readonly formKey = randomBytes(32);

  // ---------- RFC 7591 Dynamic Client Registration ----------

  @Public()
  @Post('register')
  async register(@Body() body: Record<string, unknown>, @Res() res: Response): Promise<void> {
    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.some((u) => typeof u !== 'string')) {
      res.status(400).json({ error: 'invalid_client_metadata', error_description: 'redirect_uris must be an array of strings' });
      return;
    }
    const registered = await this.oauth.registerClient({
      redirectUris: redirectUris as string[],
      clientName: typeof body.client_name === 'string' ? body.client_name : undefined,
      grantTypes: Array.isArray(body.grant_types) ? (body.grant_types as string[]) : undefined,
      responseTypes: Array.isArray(body.response_types) ? (body.response_types as string[]) : undefined,
      tokenEndpointAuthMethod: typeof body.token_endpoint_auth_method === 'string' ? body.token_endpoint_auth_method : undefined,
      scope: typeof body.scope === 'string' ? body.scope : undefined,
    });
    res.status(201).json({
      client_id: registered.clientId,
      ...(registered.clientSecret ? { client_secret: registered.clientSecret } : {}),
      client_id_issued_at: registered.clientIdIssuedAt,
      client_name: registered.clientName,
      redirect_uris: registered.redirectUris,
      grant_types: registered.grantTypes,
      response_types: registered.responseTypes,
      token_endpoint_auth_method: registered.tokenEndpointAuthMethod,
      ...(registered.scope ? { scope: registered.scope } : {}),
    });
  }

  // ---------- Authorization endpoint ----------

  @Public()
  @Get('authorize')
  async authorizeGet(@Query() query: Record<string, unknown>, @Req() req: Request, @Res() res: Response): Promise<void> {
    const request = await this.validateAuthorizeRequest(query, req, res);
    if (!request) return;
    await this.sendConsentPage(req, res, 200, request);
  }

  /**
   * Handles the form: sign in, approve or deny. Throttled like POST /auth/login
   * because it also runs a password check for anonymous callers.
   */
  @Public()
  @Throttle({ [THROTTLE_AUTH]: { limit: AUTH_THROTTLE_LIMIT, ttl: AUTH_THROTTLE_TTL_MS } })
  @Post('authorize')
  async authorizePost(@Body() body: Record<string, unknown>, @Req() req: Request, @Res() res: Response): Promise<void> {
    const request = await this.validateAuthorizeRequest(body, req, res);
    if (!request) return;
    const { client, params, redirectUri } = request;
    const session = await this.currentSession(req);

    // The signature covers every OAuth parameter and the browser's session, so a
    // form that was altered, or submitted by another site, approves nothing.
    if (!this.formTokenIsValid(text(body.form_token), this.formBinding(req, session), params)) {
      await this.sendConsentPage(req, res, 403, request, {
        error: 'This page was out of date or had been changed, so nothing was approved. Check the details and try again.',
      });
      return;
    }

    if (body.decision === 'deny') {
      this.sendReturnPage(res, client, errorRedirect(redirectUri, 'access_denied', 'The user denied the request', params.state), 'Access denied');
      return;
    }

    if (!session) {
      await this.signIn(body, req, res, request);
      return;
    }

    const campaign = text(body.campaign_id);
    const campaigns = await this.oauth.listGrantableCampaigns(Number(session.user.id));
    const refuse = (status: number, error: string) =>
      this.sendConsentPage(req, res, status, request, { error, campaign, role: text(body.role) });

    if (body.decision !== 'approve') return refuse(400, 'Choose Approve or Deny.');

    // Write access comes only from this explicit choice (#680, #2233): leaving
    // it out means viewer, whatever the app asked for.
    const chosen = Role.safeParse(body.role ?? 'viewer');
    if (!chosen.success) return refuse(400, 'Choose what the app may do.');
    const role = chosen.data;
    if (!roleAtLeast(requestedRoleCeiling(params.scope), role)) {
      return refuse(403, 'The app did not ask for that much access.');
    }

    let campaignId: number | null = null;
    let ownRole = this.highestRole(campaigns);
    if (campaign !== ALL_CAMPAIGNS) {
      if (!campaign) return refuse(400, 'Choose a campaign.');
      const match = campaigns.find((c) => String(c.id) === campaign);
      if (!match) return refuse(403, 'You do not have access to that campaign.');
      campaignId = match.id;
      ownRole = match.role;
    }
    if (!roleAtLeast(ownRole, role)) {
      return refuse(403, `You can't give an app more access than you have. The most you can choose here is ${ROLE_LABEL[ownRole]}.`);
    }

    const code = await this.oauth.issueAuthorizationCode({
      clientId: client.clientId,
      userId: Number(session.user.id),
      redirectUri,
      codeChallenge: params.code_challenge as string,
      codeChallengeMethod: 'S256',
      scope: grantedScope(role),
      resource: params.resource ?? null,
      roleScope: role,
      campaignId,
    });

    const redirect = new URL(redirectUri);
    redirect.searchParams.set('code', code);
    if (params.state) redirect.searchParams.set('state', params.state);
    this.sendReturnPage(res, client, redirect.toString(), 'Access approved');
  }

  // ---------- Token endpoint ----------

  @Public()
  @Post('token')
  async token(@Body() body: TokenBody, @Req() req: Request, @Res() res: Response): Promise<void> {
    const grantType = body.grant_type;
    // Client authentication: client_secret_basic (Authorization header) or client_secret_post (body).
    const basic = this.parseBasicAuth(req);
    const clientId = basic?.clientId ?? body.client_id;
    const clientSecret = basic?.clientSecret ?? body.client_secret;
    if (!clientId) {
      res.status(400).json({ error: 'invalid_request', error_description: 'client_id required' });
      return;
    }
    const client = await this.oauth.getClient(clientId);
    if (!client) {
      res.status(401).json({ error: 'invalid_client', error_description: 'Unknown client' });
      return;
    }
    try {
      this.oauth.assertClientAuth(client, clientSecret);
    } catch {
      res.status(401).json({ error: 'invalid_client', error_description: 'Client authentication failed' });
      return;
    }

    try {
      if (grantType === 'authorization_code') {
        if (!body.code) {
          res.status(400).json({ error: 'invalid_request', error_description: 'code required' });
          return;
        }
        const tokens = await this.oauth.exchangeAuthorizationCode({
          client,
          code: body.code,
          codeVerifier: body.code_verifier,
          redirectUri: body.redirect_uri,
          resource: body.resource,
        });
        res.status(200).json(tokens);
        return;
      }
      if (grantType === 'refresh_token') {
        if (!body.refresh_token) {
          res.status(400).json({ error: 'invalid_request', error_description: 'refresh_token required' });
          return;
        }
        const tokens = await this.oauth.exchangeRefreshToken({
          client,
          refreshToken: body.refresh_token,
          scope: body.scope,
          resource: body.resource,
        });
        res.status(200).json(tokens);
        return;
      }
      res.status(400).json({ error: 'unsupported_grant_type', error_description: `Unsupported grant_type: ${grantType}` });
    } catch (err) {
      const response = err instanceof BadRequestException ? err.getResponse() : { error: 'invalid_grant', error_description: 'Token request failed' };
      res.status(400).json(typeof response === 'object' ? response : { error: 'invalid_grant', error_description: String(response) });
    }
  }

  // ---------- RFC 7009 Revocation ----------

  @Public()
  @Post('revoke')
  async revoke(@Body() body: { token?: string }, @Res() res: Response): Promise<void> {
    if (body.token) {
      await this.oauth.revokeToken(body.token);
    }
    // RFC 7009: return 200 regardless of whether the token was recognized.
    res.status(200).json({});
  }

  // ---------- helpers ----------

  /**
   * Validates the shared authorize parameters. When they are not usable it
   * answers the request itself and returns null:
   *  - with an HTML error page while the client or redirect_uri is untrusted,
   *    when we MUST NOT redirect (OAuth 2.1 §4.1.2.1);
   *  - otherwise by sending the OAuth error back to the client.
   */
  private async validateAuthorizeRequest(input: Record<string, unknown>, req: Request, res: Response): Promise<AuthorizeRequest | null> {
    const params = readAuthorizeParams(input);
    const fail = (message: string): null => {
      this.sendHtml(res, 400, this.errorPage(message));
      return null;
    };
    if (!params) return fail('Malformed request.');
    if (!params.client_id) return fail('Missing client_id.');
    const client = await this.oauth.getClient(params.client_id);
    if (!client) return fail('Unknown client_id.');
    const redirectUri = params.redirect_uri;
    if (!redirectUri) return fail('Missing redirect_uri.');
    if (!this.oauth.clientAllowsRedirect(client, redirectUri)) return fail('redirect_uri is not registered for this client.');

    // From here the redirect_uri is trusted, so protocol errors go back to the client.
    const reject = (error: string, description: string): null => {
      const url = errorRedirect(redirectUri, error, description, params.state);
      if (req.method === 'POST') this.sendReturnPage(res, client, url, 'Authorization error');
      else res.redirect(url);
      return null;
    };
    if (params.response_type !== 'code') return reject('unsupported_response_type', 'Only response_type=code is supported');
    if (!params.code_challenge) return reject('invalid_request', 'code_challenge is required (PKCE)');
    // Leaving the method out means 'plain' (RFC 7636 §4.3), so it has to be named.
    if (params.code_challenge_method !== 'S256') return reject('invalid_request', 'code_challenge_method must be S256');
    return { client, params, redirectUri };
  }

  /** Signs in on the approval page, then reloads it so the person can choose. */
  private async signIn(body: Record<string, unknown>, req: Request, res: Response, request: AuthorizeRequest): Promise<void> {
    const username = text(body.username);
    const password = text(body.password);
    if (!username || !password) {
      await this.sendConsentPage(req, res, 401, request, { error: 'Please sign in to continue.' });
      return;
    }
    try {
      const { token } = await this.auth.login({ username, password });
      res.cookie(SESSION_COOKIE_NAME, token, sessionCookieOptions());
    } catch (err) {
      if (!(err instanceof HttpException)) throw err;
      await this.sendConsentPage(req, res, err.getStatus(), request, { error: `${err.message}.` });
      return;
    }
    // Relative, so it also works behind a reverse-proxy subpath.
    res.redirect(303, `authorize?${new URLSearchParams(request.params).toString()}`);
  }

  private async currentSession(req: Request): Promise<Session | null> {
    const token = (req as Request & { cookies?: Record<string, string> }).cookies?.[SESSION_COOKIE_NAME];
    if (!token) return null;
    const resolved = await this.auth.resolveSessionUser(token);
    // Only real, numeric-id users can be bound to a token (dev/header users never reach here).
    if (!resolved || !/^\d+$/.test(resolved.user.id)) return null;
    return { user: resolved.user, token };
  }

  private highestRole(campaigns: GrantableCampaign[]): Role {
    return campaigns.reduce<Role>((highest, c) => maxRole(highest, c.role), 'viewer');
  }

  /** What a form is tied to: the session once signed in, before that a cookie only this browser holds. */
  private formBinding(req: Request, session: Session | null): string | null {
    if (session) return `session:${session.token}`;
    const nonce = (req as Request & { cookies?: Record<string, string> }).cookies?.[FORM_COOKIE_NAME];
    return nonce ? `browser:${nonce}` : null;
  }

  private signForm(expires: string, binding: string, params: AuthorizeParams): string {
    return createHmac('sha256', this.formKey)
      .update(JSON.stringify([expires, binding, ...AUTHORIZE_PARAMS.map((name) => params[name] ?? null)]))
      .digest('base64url');
  }

  private formTokenIsValid(token: string, binding: string | null, params: AuthorizeParams): boolean {
    const [expires, signature] = token.split('.');
    if (!binding || !signature || !(Number(expires) > Date.now())) return false;
    const presented = Buffer.from(signature);
    const expected = Buffer.from(this.signForm(expires, binding, params));
    return presented.length === expected.length && timingSafeEqual(presented, expected);
  }

  private parseBasicAuth(req: Request): { clientId: string; clientSecret: string } | null {
    const header = req.headers['authorization'];
    if (typeof header !== 'string' || !header.startsWith('Basic ')) return null;
    try {
      const decoded = Buffer.from(header.slice('Basic '.length).trim(), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx < 0) return null;
      return {
        clientId: decodeURIComponent(decoded.slice(0, idx)),
        clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
      };
    } catch {
      return null;
    }
  }

  private sendHtml(res: Response, status: number, html: string): void {
    res
      .status(status)
      .set({
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
      })
      .type('html')
      .send(html);
  }

  /**
   * Answers a submitted form by sending the browser on to the app. A page that
   * moves on by itself, not a redirect: browsers apply `form-action` to every
   * redirect after a form post, including ones the app's own callback makes, so
   * a redirect here can be blocked without the person seeing why (#2233).
   * `url` must be built from a redirect this client registered.
   */
  private sendReturnPage(res: Response, client: ClientRow, url: string, title: string): void {
    this.sendHtml(
      res,
      200,
      this.htmlShell(
        title,
        `<h1>${esc(title)}</h1>
         <p>Taking you back to <strong><bdi>${esc(displayClientName(client))}</bdi></strong>.</p>
         <p>If nothing opens, <a href="${esc(url)}" rel="noreferrer">try again</a>. If that does not help, start again from the app.</p>
         <p class="muted">You can close this page once you are back in the app.</p>`,
        `<meta http-equiv="refresh" content="0;url=${esc(url)}">`,
      ),
    );
  }

  private errorPage(message: string): string {
    return this.htmlShell(
      'Authorization error',
      `<h1>Authorization error</h1><p class="err" role="alert">${esc(message)}</p>
       <p class="muted">This request cannot be completed. You can close this window.</p>`,
    );
  }

  private async sendConsentPage(
    req: Request,
    res: Response,
    status: number,
    { client, params, redirectUri }: AuthorizeRequest,
    view: { error?: string; campaign?: string; role?: string } = {},
  ): Promise<void> {
    const session = await this.currentSession(req);
    let binding = this.formBinding(req, session);
    if (!binding) {
      const nonce = randomBytes(32).toString('base64url');
      res.cookie(FORM_COOKIE_NAME, nonce, {
        httpOnly: true,
        sameSite: 'lax',
        path: joinPublicBase('/oauth'),
        maxAge: FORM_TTL_MS,
        secure: resolveCookieSecure(),
      });
      binding = `browser:${nonce}`;
    }
    const expires = String(Date.now() + FORM_TTL_MS);
    const hidden = Object.entries({ ...params, form_token: `${expires}.${this.signForm(expires, binding, params)}` })
      .map(([name, value]) => `<input type="hidden" name="${name}" value="${esc(value)}">`)
      .join('');

    const step = session
      ? this.choicesBlock(session.user, await this.oauth.listGrantableCampaigns(Number(session.user.id)), params.scope, view)
      : `<p>Sign in to Campfire to continue.</p>
         <div class="field"><label>Username<input name="username" autocomplete="username" required></label></div>
         <div class="field"><label>Password<input name="password" type="password" autocomplete="current-password" required></label></div>
         <p class="muted">If you use single sign-on, sign in to Campfire in another tab and then reload this page.</p>
         ${this.actions('sign_in', 'Sign in')}`;

    this.sendHtml(
      res,
      status,
      this.htmlShell(
        'Connect to Campfire',
        `<h1>Connect to Campfire</h1>
         <p>An app calling itself <strong><bdi>${esc(displayClientName(client))}</bdi></strong> wants to use Campfire as you.
         Apps choose their own name, and Campfire has not checked this one.</p>
         ${this.destinationBlock(redirectUri)}
         ${view.error ? `<p class="err" role="alert">${esc(view.error)}</p>` : ''}
         <form method="post" action="authorize">${hidden}${step}</form>`,
      ),
    );
  }

  /** Says exactly where the approval goes; the MCP spec requires showing the host. */
  private destinationBlock(redirectUri: string): string {
    const url = new URL(redirectUri);
    const isWeb = url.protocol === 'https:' || url.protocol === 'http:';
    const where = `<strong class="host">${esc(isWeb ? url.host : `${url.protocol}//${url.host}`)}</strong>`;
    const [destination, advice] = isLoopbackRedirect(url)
      ? [`a program on this computer, at ${where}`, 'Only approve if you just started this from an app on this computer.']
      : isWeb
        ? [where, 'Only approve if you know this address and started this yourself.']
        : [`an app on this device that opens ${where} links`, 'Only approve if you just started this from that app.'];
    return `<div class="box"><p>If you approve, access goes to ${destination}.</p><p class="muted">${advice}</p></div>`;
  }

  private choicesBlock(
    user: RequestUser,
    campaigns: GrantableCampaign[],
    scope: string | undefined,
    view: { campaign?: string; role?: string },
  ): string {
    const ceiling = minRole(requestedRoleCeiling(scope), this.highestRole(campaigns));
    const offered = (['viewer', 'player', 'dm'] as const).filter((role) => roleAtLeast(ceiling, role));
    const checked = offered.find((role) => role === view.role) ?? 'viewer';
    const levels = offered
      .map(
        (role) => `<div class="choice"><input type="radio" id="role-${role}" name="role" value="${role}"${role === checked ? ' checked' : ''} aria-describedby="help-${role}">
          <div><label for="role-${role}">${ROLE_LABEL[role]}</label><p class="muted" id="help-${role}">${ROLE_HELP[role]}</p></div></div>`,
      )
      .join('');

    // One campaign needs no choosing. With several, nothing is preselected, so
    // the wider "all campaigns" option is always a deliberate pick.
    const selected = view.campaign || (campaigns.length === 1 ? String(campaigns[0].id) : campaigns.length === 0 ? ALL_CAMPAIGNS : '');
    const option = (value: string, label: string) =>
      `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(label)}</option>`;
    const options = [
      ...(campaigns.length > 1 ? [option('', 'Choose a campaign')] : []),
      ...campaigns.map((c) => option(String(c.id), `${c.name} (you are ${ROLE_IN_CAMPAIGN[c.role]})`)),
      option(ALL_CAMPAIGNS, 'All my campaigns, including ones I join later'),
    ].join('');

    return `<p>Signed in as <strong><bdi>${esc(user.name)}</bdi></strong>.</p>
      <div class="field"><label for="campaign">Campaign</label><select id="campaign" name="campaign_id" required>${options}</select></div>
      <fieldset><legend>What the app may do</legend>${levels}
        <p class="muted">The app never gets more access than you have in a campaign, and never gets server admin access. It cannot use your API tokens, account settings or AI provider settings.</p></fieldset>
      ${this.actions('approve', 'Approve')}`;
  }

  private actions(value: string, label: string): string {
    return `<div class="actions">
      <button type="submit" name="decision" value="${value}" class="primary">${label}</button>
      <button type="submit" name="decision" value="deny" class="secondary" formnovalidate>Deny</button>
    </div>`;
  }

  private htmlShell(title: string, inner: string, head = ''): string {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>${head}
<style>
:root{color-scheme:light dark}
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1.2rem;line-height:1.5}
h1{font-size:1.3rem;margin:0 0 1rem}
.field{margin:.8rem 0}
label{display:block;font-weight:600;font-size:.9rem}
input,select{width:100%;padding:.5rem;margin-top:.3rem;font-size:1rem;box-sizing:border-box}
.muted{color:light-dark(#666,#aaa);font-size:.8rem;font-weight:400;margin:.3rem 0 0}
.box{border:1px solid #8886;padding:.6rem .8rem;border-radius:.4rem}
.box p{margin:0}
.host{overflow-wrap:anywhere}
fieldset{border:0;padding:0;margin:.8rem 0}
legend{font-weight:600;font-size:.9rem;padding:0}
.choice{display:flex;gap:.6rem;margin:.6rem 0}
.choice input{width:auto;margin:.2rem 0 0;flex:none}
.choice .muted{margin:0}
.err{color:light-dark(#b00020,#ff8a80);font-weight:600}
.actions{display:flex;gap:.6rem;margin-top:1.4rem}
button{padding:.6rem 1rem;font-size:1rem;border-radius:.4rem;border:1px solid #8884;cursor:pointer}
.primary{background:#b4531f;color:#fff;border-color:#b4531f}
.secondary{background:transparent}
</style></head><body>${inner}</body></html>`;
  }
}
