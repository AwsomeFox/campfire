import fs from 'node:fs';
import { hashOpaqueToken } from '../../src/common/crypto';
import { openDatabase, type DrizzleDb } from '../../src/db/db.module';
import { OAuthService, type ClientRow } from '../../src/modules/oauth/oauth.service';
import { makeTempDataDir } from './fixtures';

/**
 * Issue #2233 — connections made before the approval page let people choose keep
 * exactly the access they had, before and after a refresh, whatever the client
 * asks for when refreshing.
 */
describe('OAuth connections made by earlier versions', () => {
  let dataDir: string;
  let db: ReturnType<typeof openDatabase>;
  let service: OAuthService;
  let client: ClientRow;
  let n = 0;

  beforeAll(async () => {
    dataDir = makeTempDataDir();
    db = openDatabase(dataDir);
    service = new OAuthService(db.orm as DrizzleDb);
    const now = new Date().toISOString();
    db.sqlite
      .prepare("INSERT INTO users (username, display_name, password_hash, server_role, disabled, created_at, updated_at) VALUES ('old', 'Old', NULL, 'user', 0, ?, ?)")
      .run(now, now);
    const registered = await service.registerClient({ redirectUris: ['https://client.example.test/cb'] });
    client = (await service.getClient(registered.clientId))!;
  });

  afterAll(() => {
    if (db.sqlite.open) db.sqlite.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function storedGrant(scope: string | null, roleScope: string): { access: string; refresh: string } {
    n += 1;
    const [access, refresh] = [`cf_mcp_old_${n}`, `cf_ref_old_${n}`];
    const later = new Date(Date.now() + 3_600_000).toISOString();
    db.sqlite
      .prepare(
        'INSERT INTO oauth_access_tokens (token_hash, refresh_hash, family_id, client_id, user_id, scope, role_scope, expires_at, refresh_expires_at, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)',
      )
      .run(hashOpaqueToken(access), hashOpaqueToken(refresh), `family-${n}`, client.clientId, scope, roleScope, later, later, new Date().toISOString());
    return { access, refresh };
  }

  const accessOf = async (token: string) => {
    const context = (await service.resolveAccessToken(token))?.tokenContext;
    return `${context?.scope} ${context?.writeScope}`;
  };

  it.each([
    [null, 'dm', 'dm'],
    ['mcp dm', 'dm', 'dm'],
    ['mcp', 'viewer', 'viewer'],
    ['mcp dm player viewer', 'viewer', 'viewer'],
    // Minted before #680: reported viewer while recording 'dm'. Only the scope counts.
    ['viewer', 'dm', 'viewer'],
  ])('scope %j recorded with role %j stays %s through every kind of refresh', async (scope, roleScope, expected) => {
    expect(await accessOf(storedGrant(scope, roleScope).access)).toBe(`${expected} direct`);
    for (const requested of [undefined, '', 'mcp', 'dm', 'mcp dm player viewer']) {
      const refreshed = await service.exchangeRefreshToken({
        client,
        refreshToken: storedGrant(scope, roleScope).refresh,
        scope: requested,
      });
      expect([requested, await accessOf(refreshed.access_token)]).toEqual([requested, `${expected} direct`]);
    }
  });
});
