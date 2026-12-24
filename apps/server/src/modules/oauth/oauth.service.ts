import { randomUUID, timingSafeEqual } from 'node:crypto';
import { BadRequestException, Inject, Injectable, UnauthorizedException, type OnApplicationBootstrap } from '@nestjs/common';
import { and, asc, eq, isNull, lt, or } from 'drizzle-orm';
import { Role } from '@campfire/schema';
import { DB, type DrizzleDb } from '../../db/db.module';
import { auditLog, campaignMembers, campaigns, oauthClients, oauthAuthCodes, oauthAccessTokens, users } from '../../db/schema';
import { nowIso } from '../../common/time';
import {
  generateAuthorizationCode,
  generateOAuthAccessToken,
  generateOAuthClientId,
  generateOAuthClientSecret,
  generateOAuthRefreshToken,
  hashOpaqueToken,
  pkceS256Challenge,
} from '../../common/crypto';
import { maxRole, minRole, type RequestUser, type TokenContext } from '../../common/user.types';

/** Authorization code lifetime — short, per OAuth 2.1 (single-use, redeemed seconds later). */
const AUTH_CODE_TTL_MS = 10 * 60 * 1000;
/** Access-token lifetime. Kept modest; connectors refresh transparently via the refresh token. */
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
/** Refresh-token lifetime — long-lived so a connector stays linked without re-consent. */
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** Retained refresh replay sentinels only need to live through their expiry. */
const OAUTH_PURGE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The one scope Campfire advertises and names in the /mcp 401 (issue #2233).
 * It asks for a connection, not for a level of access: the person picks the
 * level on the approval page. Clients request every advertised scope, so
 * advertising the role scopes too made them ask for all levels at once.
 * 'dm', 'player' and 'viewer' are still understood when a client sends them.
 */
export const MCP_SCOPE = 'mcp';

/**
 * The widest authority a connector can ever hold when its token carries no
 * role scope. Issue #680: this is the LEAST-privilege role, not 'dm' — a token
 * that reports only 'mcp' (or nothing) is read-only. The previous 'dm' default
 * meant a token that REPORTED scope=viewer (or no role scope at all) could
 * still carry DM authority, defeating the consent screen entirely.
 */
const DEFAULT_OAUTH_ROLE_SCOPE: Role = 'viewer';

function rolesInScope(scope: string | null | undefined): Role[] {
  return (scope ?? '').split(/\s+/).flatMap((token) => {
    const parsed = Role.safeParse(token);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * Derives the enforced authority (Campfire role cap) from the `scope` stored on
 * an issued TOKEN. Issue #680: what a token reports is what it can do.
 *
 * `scope` is a space-separated list (RFC 6749 §3.3). With several role scopes
 * the narrowest wins; 'mcp' is a non-authoritative connector scope (it grants
 * MCP access, not campaign authority) and is ignored here. With no role scope
 * the token falls back to the least-privilege viewer cap, so a token that
 * reports only 'mcp' can never write canon.
 */
export function roleScopeFromScope(scope: string | null | undefined): Role {
  const roles = rolesInScope(scope);
  return roles.length === 0 ? DEFAULT_OAUTH_ROLE_SCOPE : roles.reduce((a, b) => minRole(a, b));
}

/**
 * The highest level a REQUEST leaves open (issue #2233). This is only a
 * ceiling for the approval page: it never grants anything by itself. A request
 * that names no role ('mcp', or nothing) leaves the level entirely to the
 * person; one that names roles is bounded by the highest it named, so a client
 * that asked only for 'viewer' can never be handed more.
 */
export function requestedRoleCeiling(scope: string | null | undefined): Role {
  const roles = rolesInScope(scope);
  return roles.length === 0 ? 'dm' : roles.reduce((a, b) => maxRole(a, b));
}

/**
 * Marks a token that may not write at all. A campaign viewer may still add
 * notes, roll dice or start a campaign, so 'viewer' alone is not read-only.
 * Connections made before #2233 do not carry this and keep what they had.
 */
const READ_ONLY_SCOPE = 'read-only';

/**
 * The scope recorded on, and reported for, a grant of `role`. The lowest level
 * is read-only, so that write access always comes from choosing a higher one.
 */
export function grantedScope(role: Role): string {
  return role === 'viewer' ? `${MCP_SCOPE} viewer ${READ_ONLY_SCOPE}` : `${MCP_SCOPE} ${role}`;
}

/** Schemes that would run code or open local content instead of reaching an app. */
const UNSAFE_REDIRECT_SCHEMES = new Set(['javascript:', 'data:', 'blob:', 'file:', 'vbscript:']);

function isUnsafeRedirect(url: URL): boolean {
  return UNSAFE_REDIRECT_SCHEMES.has(url.protocol);
}

/** RFC 8252 §7.3 loopback redirect; `localhost` is included because Claude Code and others use it. */
export function isLoopbackRedirect(url: URL): boolean {
  return url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
}

/** The redirect without its port when it is a loopback address, otherwise null. */
function loopbackRedirectIgnoringPort(uri: string): string | null {
  if (!URL.canParse(uri)) return null;
  const url = new URL(uri);
  if (!isLoopbackRedirect(url)) return null;
  url.port = '';
  return url.href;
}

export interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: string;
  scope: string | null;
  clientIdIssuedAt: number;
}

export interface ClientRow {
  clientId: string;
  secretHash: string | null;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: string;
  scope: string | null;
}

export interface OAuthTokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token?: string;
  scope?: string;
}

export interface IssueCodeInput {
  clientId: string;
  userId: number;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string | null;
  resource: string | null;
  roleScope: Role;
  campaignId: number | null;
}

/** A campaign the approving person belongs to, with the role they really hold there. */
export interface GrantableCampaign {
  id: number;
  name: string;
  role: Role;
}

export interface ResolvedOAuthToken {
  user: RequestUser;
  tokenContext: TokenContext;
}

/**
 * Minimal OAuth 2.1 authorization server (issue #37) letting Campfire's `/mcp`
 * endpoint be added as a Claude connector without a hand-copied PAT.
 *
 * Campfire is BOTH the authorization server and the resource server here. The
 * flow is standard AuthZ-code + PKCE (S256), with Dynamic Client Registration
 * (RFC 7591) so a client like Claude can self-register. The actual human
 * authentication happens on GET/POST /oauth/authorize, which reuses Campfire's
 * own login (a session cookie — from local OR OIDC login — or a local
 * username/password check). The issued access token maps onto the SAME
 * RequestUser + TokenContext model as a PAT, so every effective-role cap
 * (min(scope, membership), single-campaign binding) is enforced downstream with
 * zero new authorization logic — see resolveAccessToken().
 */
@Injectable()
export class OAuthService implements OnApplicationBootstrap {
  constructor(@Inject(DB) private readonly db: DrizzleDb) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.purgeExpired();
    const timer = setInterval(() => {
      void this.purgeExpired();
    }, OAUTH_PURGE_INTERVAL_MS);
    timer.unref();
  }

  // ---------- Dynamic Client Registration (RFC 7591) ----------

  async registerClient(input: {
    redirectUris: string[];
    clientName?: string;
    grantTypes?: string[];
    responseTypes?: string[];
    tokenEndpointAuthMethod?: string;
    scope?: string;
  }): Promise<RegisteredClient> {
    if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0) {
      throw new BadRequestException({ error: 'invalid_client_metadata', error_description: 'redirect_uris is required' });
    }
    for (const uri of input.redirectUris) {
      let parsed: URL;
      try {
        parsed = new URL(uri);
      } catch {
        throw new BadRequestException({ error: 'invalid_redirect_uri', error_description: `Invalid redirect_uri: ${uri}` });
      }
      if (isUnsafeRedirect(parsed)) {
        throw new BadRequestException({ error: 'invalid_redirect_uri', error_description: 'Disallowed redirect_uri scheme' });
      }
    }

    const authMethod = input.tokenEndpointAuthMethod ?? 'none';
    const grantTypes = input.grantTypes && input.grantTypes.length > 0 ? input.grantTypes : ['authorization_code', 'refresh_token'];
    const responseTypes = input.responseTypes && input.responseTypes.length > 0 ? input.responseTypes : ['code'];

    // Only confidential clients get a secret; public (PKCE) clients — like Claude — do not.
    const clientId = generateOAuthClientId();
    let clientSecret: string | undefined;
    let secretHash: string | null = null;
    if (authMethod !== 'none') {
      clientSecret = generateOAuthClientSecret();
      secretHash = hashOpaqueToken(clientSecret);
    }

    const ts = nowIso();
    await this.db.insert(oauthClients).values({
      clientId,
      secretHash,
      clientName: input.clientName ?? '',
      redirectUris: JSON.stringify(input.redirectUris),
      grantTypes: JSON.stringify(grantTypes),
      responseTypes: JSON.stringify(responseTypes),
      tokenEndpointAuthMethod: authMethod,
      scope: input.scope ?? null,
      createdAt: ts,
    });

    return {
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      clientName: input.clientName ?? '',
      redirectUris: input.redirectUris,
      grantTypes,
      responseTypes,
      tokenEndpointAuthMethod: authMethod,
      scope: input.scope ?? null,
      clientIdIssuedAt: Math.floor(Date.parse(ts) / 1000),
    };
  }

  async getClient(clientId: string): Promise<ClientRow | null> {
    const [row] = await this.db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)).limit(1);
    if (!row) return null;
    return {
      clientId: row.clientId,
      secretHash: row.secretHash,
      clientName: row.clientName,
      redirectUris: JSON.parse(row.redirectUris) as string[],
      grantTypes: JSON.parse(row.grantTypes) as string[],
      responseTypes: JSON.parse(row.responseTypes) as string[],
      tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
      scope: row.scope,
    };
  }

  // ---------- Authorization endpoint ----------

  /**
   * Campaigns this person may connect an app to. Membership rows only: a
   * server admin holds no implicit campaign role, and a temporary guest-DM
   * grant is not a basis for a long-lived connection.
   */
  async listGrantableCampaigns(userId: number): Promise<GrantableCampaign[]> {
    const rows = await this.db
      .select({ id: campaigns.id, name: campaigns.name, role: campaignMembers.role })
      .from(campaignMembers)
      .innerJoin(campaigns, eq(campaigns.id, campaignMembers.campaignId))
      .where(and(eq(campaignMembers.userId, userId), isNull(campaigns.deletedAt)))
      .orderBy(asc(campaigns.name), asc(campaigns.id));
    return rows.map((row) => ({ ...row, role: this.parseRole(row.role) }));
  }

  /** Issues a single-use authorization code bound to the consenting user + PKCE challenge. Returns the raw code. */
  async issueAuthorizationCode(input: IssueCodeInput): Promise<string> {
    const code = generateAuthorizationCode();
    const ts = nowIso();
    await this.db.insert(oauthAuthCodes).values({
      codeHash: hashOpaqueToken(code),
      clientId: input.clientId,
      userId: input.userId,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: input.codeChallengeMethod,
      scope: input.scope,
      resource: input.resource,
      roleScope: input.roleScope,
      campaignId: input.campaignId,
      expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS).toISOString(),
      createdAt: ts,
    });
    return code;
  }

  // ---------- Token endpoint ----------

  /**
   * grant_type=authorization_code. Validates the code (unexpired, matching
   * client + redirect_uri), enforces PKCE (S256 only), then issues an
   * access + refresh token pair. The code is single-use — deleted on redemption.
   */
  async exchangeAuthorizationCode(input: {
    client: ClientRow;
    code: string;
    codeVerifier?: string;
    redirectUri?: string;
    resource?: string;
  }): Promise<OAuthTokenResponse> {
    const codeHash = hashOpaqueToken(input.code);
    const row = await this.findAuthorizationCode(codeHash);
    if (!row) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Authorization code not found' });
    }
    // Claim with one conditional write. Concurrent processes may both have read
    // the row, but only the DELETE that changes one row is allowed to continue.
    // This intentionally remains before validation: as before #679, any token-
    // endpoint attempt consumes a recognized code, including a failed PKCE or
    // redirect/client check.
    const claimed = this.db
      .delete(oauthAuthCodes)
      .where(and(eq(oauthAuthCodes.id, row.id), eq(oauthAuthCodes.codeHash, codeHash)))
      .run();
    if (claimed.changes !== 1) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Authorization code not found' });
    }

    if (row.clientId !== input.client.clientId) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Authorization code was issued to a different client' });
    }
    if (new Date(row.expiresAt).getTime() < Date.now()) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Authorization code expired' });
    }
    if (input.redirectUri !== undefined && input.redirectUri !== row.redirectUri) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
    }

    // PKCE (RFC 7636): mandatory — every code captured a challenge.
    if (!input.codeVerifier) {
      throw new BadRequestException({ error: 'invalid_request', error_description: 'code_verifier required' });
    }
    const expected = pkceS256Challenge(input.codeVerifier);
    const expectedBuffer = Buffer.from(expected, 'utf8');
    const challengeBuffer = Buffer.from(row.codeChallenge, 'utf8');
    if (expectedBuffer.length !== challengeBuffer.length || !timingSafeEqual(expectedBuffer, challengeBuffer)) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
    }

    return this.issueTokenPair({
      clientId: row.clientId,
      userId: row.userId,
      scope: row.scope,
      resource: input.resource ?? row.resource,
      roleScope: this.parseRole(row.roleScope),
      campaignId: row.campaignId,
    });
  }

  /**
   * grant_type=refresh_token. Rotates the refresh token (the old one is
   * atomically marked consumed) and issues a fresh pair carrying the same
   * user/role/campaign caps. Reusing a consumed generation revokes its complete
   * family and emits one redacted audit event.
   *
   * A refresh can lower access but never raise it. Some clients repeat the scope
   * they first asked for ('mcp') on every refresh, although the person granted
   * 'mcp dm'; naming no role therefore keeps the level already held (#2233).
   */
  async exchangeRefreshToken(input: {
    client: ClientRow;
    refreshToken: string;
    scope?: string;
    resource?: string;
  }): Promise<OAuthTokenResponse> {
    const refreshHash = hashOpaqueToken(input.refreshToken);
    const row = await this.findRefreshToken(refreshHash);
    if (!row || !row.refreshExpiresAt) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Refresh token not found' });
    }
    if (row.clientId !== input.client.clientId) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Refresh token was issued to a different client' });
    }
    if (new Date(row.refreshExpiresAt).getTime() < Date.now()) {
      this.db
        .update(oauthAccessTokens)
        .set({ revokedAt: nowIso() })
        .where(and(eq(oauthAccessTokens.id, row.id), isNull(oauthAccessTokens.revokedAt)))
        .run();
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Refresh token expired' });
    }
    if (row.refreshConsumedAt) {
      this.revokeRefreshFamilyOnReplay(row);
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Refresh token not found' });
    }
    if (row.revokedAt || row.familyRevokedAt) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Refresh token not found' });
    }

    const held = this.enforcedRole(row);
    const role = input.scope ? minRole(held, requestedRoleCeiling(input.scope)) : held;

    const ts = nowIso();
    const outcome = this.db.transaction((tx) => {
      const claim = tx
        .update(oauthAccessTokens)
        .set({ refreshConsumedAt: ts, revokedAt: ts })
        .where(
          and(
            eq(oauthAccessTokens.id, row.id),
            eq(oauthAccessTokens.refreshHash, refreshHash),
            isNull(oauthAccessTokens.refreshConsumedAt),
            isNull(oauthAccessTokens.revokedAt),
            isNull(oauthAccessTokens.familyRevokedAt),
          ),
        )
        .run();

      if (claim.changes !== 1) {
        const current = tx.select().from(oauthAccessTokens).where(eq(oauthAccessTokens.id, row.id)).limit(1).get();
        if (current?.refreshConsumedAt) this.revokeRefreshFamilyOnReplayTx(tx, current, ts);
        return null;
      }

      // Generate and persist the successor only after this transaction owns the
      // one-time claim. The insert and claim commit or roll back together.
      const pair = this.buildTokenPair({
        clientId: row.clientId,
        userId: row.userId,
        scope: role === held ? row.scope : grantedScope(role),
        resource: input.resource ?? row.resource,
        roleScope: role,
        campaignId: row.campaignId,
        familyId: row.familyId,
      });
      tx.insert(oauthAccessTokens).values(pair.values).run();
      return pair.response;
    });

    if (!outcome) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Refresh token not found' });
    }
    return outcome;
  }

  private async issueTokenPair(input: {
    clientId: string;
    userId: number;
    scope: string | null;
    resource: string | null;
    roleScope: Role;
    campaignId: number | null;
  }): Promise<OAuthTokenResponse> {
    const pair = this.buildTokenPair({ ...input, familyId: randomUUID() });
    await this.db.insert(oauthAccessTokens).values(pair.values);
    return pair.response;
  }

  private buildTokenPair(input: {
    clientId: string;
    userId: number;
    scope: string | null;
    resource: string | null;
    roleScope: Role;
    campaignId: number | null;
    familyId: string;
  }) {
    const accessToken = generateOAuthAccessToken();
    const refreshToken = generateOAuthRefreshToken();
    const ts = nowIso();
    return {
      values: {
        tokenHash: hashOpaqueToken(accessToken),
        refreshHash: hashOpaqueToken(refreshToken),
        familyId: input.familyId,
        clientId: input.clientId,
        userId: input.userId,
        scope: input.scope,
        resource: input.resource,
        roleScope: input.roleScope,
        campaignId: input.campaignId,
        expiresAt: new Date(Date.now() + ACCESS_TOKEN_TTL_MS).toISOString(),
        refreshExpiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS).toISOString(),
        refreshConsumedAt: null,
        revokedAt: null,
        familyRevokedAt: null,
        createdAt: ts,
      },
      response: {
        access_token: accessToken,
        token_type: 'Bearer' as const,
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        refresh_token: refreshToken,
        ...(input.scope ? { scope: input.scope } : {}),
      },
    };
  }

  /** RFC 7009 token revocation — accepts an access OR refresh token; no error if unknown. */
  async revokeToken(rawToken: string): Promise<void> {
    const hash = hashOpaqueToken(rawToken);
    await this.db
      .update(oauthAccessTokens)
      .set({ revokedAt: nowIso() })
      .where(or(eq(oauthAccessTokens.tokenHash, hash), eq(oauthAccessTokens.refreshHash, hash)));
  }

  /**
   * Called from SessionAuthGuard for `Authorization: Bearer cf_mcp_...`. Resolves
   * a live (unexpired) access token to the owning user + a TokenContext capturing
   * its role/campaign caps — the SAME shape a PAT produces, so downstream role
   * resolution is identical. OAuth tokens never carry server-admin power.
   */
  async resolveAccessToken(rawToken: string): Promise<ResolvedOAuthToken | null> {
    const [row] = await this.db.select().from(oauthAccessTokens).where(eq(oauthAccessTokens.tokenHash, hashOpaqueToken(rawToken))).limit(1);
    if (!row) return null;
    if (row.revokedAt || row.familyRevokedAt) return null;
    if (new Date(row.expiresAt).getTime() < Date.now()) {
      // Expired access token: leave the row (refresh may still be valid) — just reject the access use.
      return null;
    }

    const [owner] = await this.db.select().from(users).where(eq(users.id, row.userId)).limit(1);
    if (!owner || owner.disabled) return null;

    const user: RequestUser = {
      id: String(owner.id),
      name: owner.displayName || owner.username,
      serverRole: owner.serverRole as RequestUser['serverRole'],
    };
    const tokenContext: TokenContext = {
      tokenId: row.id,
      name: `oauth:${row.clientId}`,
      connectedApp: true,
      scope: this.enforcedRole(row),
      // Connectors have no separate write-mode choice (issue #158 added that to
      // PATs): they write directly within their role, or not at all when read-only.
      writeScope: row.scope?.split(' ').includes(READ_ONLY_SCOPE) ? 'none' : 'direct',
      campaignId: row.campaignId,
      adminEnabled: false, // OAuth connector tokens never carry server-admin power
    };
    return { user, tokenContext };
  }

  /** Best-effort GC of expired codes/tokens; safe to call opportunistically. */
  async purgeExpired(): Promise<void> {
    const now = nowIso();
    await this.db.delete(oauthAuthCodes).where(lt(oauthAuthCodes.expiresAt, now));
    await this.db.delete(oauthAccessTokens).where(lt(oauthAccessTokens.refreshExpiresAt, now));
  }

  /** Separate read helpers make the read/claim boundary explicit and testable. */
  private async findAuthorizationCode(codeHash: string) {
    const [row] = await this.db.select().from(oauthAuthCodes).where(eq(oauthAuthCodes.codeHash, codeHash)).limit(1);
    return row;
  }

  private async findRefreshToken(refreshHash: string) {
    const [row] = await this.db.select().from(oauthAccessTokens).where(eq(oauthAccessTokens.refreshHash, refreshHash)).limit(1);
    return row;
  }

  private revokeRefreshFamilyOnReplay(row: typeof oauthAccessTokens.$inferSelect): void {
    const ts = nowIso();
    this.db.transaction((tx) => this.revokeRefreshFamilyOnReplayTx(tx, row, ts));
  }

  private revokeRefreshFamilyOnReplayTx(
    tx: Parameters<Parameters<DrizzleDb['transaction']>[0]>[0],
    row: typeof oauthAccessTokens.$inferSelect,
    ts: string,
  ): void {
    const revoked = tx
      .update(oauthAccessTokens)
      .set({ familyRevokedAt: ts, revokedAt: ts })
      .where(and(eq(oauthAccessTokens.familyId, row.familyId), isNull(oauthAccessTokens.familyRevokedAt)))
      .run();
    if (revoked.changes === 0) return;

    tx.insert(auditLog)
      .values({
        campaignId: row.campaignId,
        actor: `oauth:${row.clientId}`,
        actorRole: this.parseRole(row.roleScope),
        action: 'oauth.refresh_replay',
        entityType: 'oauth_token',
        entityId: row.id,
        detail: JSON.stringify({ clientId: row.clientId, familyRevoked: true }),
        createdAt: ts,
      })
      .run();
  }

  /**
   * The role cap a stored token really has. Issue #680: the scope the token
   * reports is what bounds it. `roleScope` is the historical grant of record and
   * can no longer WIDEN past the scope: legacy rows minted before that fix with
   * no scope at all fall back to the stored roleScope so existing connectors
   * keep working, while any row carrying a scope is bounded by it.
   */
  private enforcedRole(row: { scope: string | null; roleScope: string }): Role {
    const stored = this.parseRole(row.roleScope);
    return row.scope ? minRole(roleScopeFromScope(row.scope), stored) : stored;
  }

  private parseRole(value: string): Role {
    const parsed = Role.safeParse(value);
    return parsed.success ? parsed.data : 'viewer';
  }

  /**
   * Validates a token-endpoint client authentication. Public clients (auth
   * method "none") authenticate solely via PKCE and need no secret; confidential
   * clients must present the matching secret. Throws 401 on mismatch.
   */
  assertClientAuth(client: ClientRow, presentedSecret: string | undefined): void {
    if (client.secretHash === null) return; // public client
    if (!presentedSecret || hashOpaqueToken(presentedSecret) !== client.secretHash) {
      throw new UnauthorizedException({ error: 'invalid_client', error_description: 'Client authentication failed' });
    }
  }

  /**
   * Is `redirectUri` one this client registered? Exact match, per OAuth 2.1,
   * with the one exception RFC 8252 §7.3 requires: a loopback redirect may come
   * back on a different port, because a native app listens on whichever port is
   * free. Scheme, host, path and query must still match.
   */
  clientAllowsRedirect(client: ClientRow, redirectUri: string): boolean {
    // Checked again here: older registrations were held to a shorter list.
    if (!URL.canParse(redirectUri) || isUnsafeRedirect(new URL(redirectUri))) return false;
    if (client.redirectUris.includes(redirectUri)) return true;
    const requested = loopbackRedirectIgnoringPort(redirectUri);
    return requested !== null && client.redirectUris.some((uri) => loopbackRedirectIgnoringPort(uri) === requested);
  }
}
