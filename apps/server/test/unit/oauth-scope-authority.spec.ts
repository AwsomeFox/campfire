import { grantedScope, requestedRoleCeiling, roleScopeFromScope } from '../../src/modules/oauth/oauth.service';

/**
 * Issue #680 — OAuth scopes must enforce authority instead of defaulting
 * independently to DM. The `scope` a token carries is the single source of
 * truth for its role cap. Issue #2233 — what a client REQUESTS is only a
 * ceiling on what the person may choose; the choice decides the token's scope.
 *
 * These unit tests pin the pure derivation helpers so the contract is
 * documented independently of the HTTP / MCP plumbing covered by the e2e spec.
 */
describe('OAuth scope -> authority derivation (#680)', () => {
  describe('roleScopeFromScope', () => {
    it('returns the explicit role when a single role scope is requested', () => {
      expect(roleScopeFromScope('viewer')).toBe('viewer');
      expect(roleScopeFromScope('player')).toBe('player');
      expect(roleScopeFromScope('dm')).toBe('dm');
    });

    it('ignores the non-authoritative "mcp" connector scope', () => {
      // 'mcp' grants MCP access, not campaign authority — on its own it must
      // never yield a write-capable token.
      expect(roleScopeFromScope('mcp')).toBe('viewer');
    });

    it('intersects multiple role scopes to the narrowest', () => {
      expect(roleScopeFromScope('dm viewer')).toBe('viewer');
      expect(roleScopeFromScope('player viewer')).toBe('viewer');
      expect(roleScopeFromScope('dm player')).toBe('player');
    });

    it('keeps the narrowest role when mcp is mixed in', () => {
      expect(roleScopeFromScope('mcp dm')).toBe('dm');
      expect(roleScopeFromScope('mcp viewer')).toBe('viewer');
      expect(roleScopeFromScope('mcp player dm')).toBe('player');
    });

    it('falls back to least-privilege viewer when no role scope is present', () => {
      expect(roleScopeFromScope(null)).toBe('viewer');
      expect(roleScopeFromScope(undefined)).toBe('viewer');
      expect(roleScopeFromScope('')).toBe('viewer');
      expect(roleScopeFromScope('   ')).toBe('viewer');
    });

    it('ignores unknown scope tokens', () => {
      expect(roleScopeFromScope('openid email')).toBe('viewer');
      expect(roleScopeFromScope('openid viewer')).toBe('viewer');
      expect(roleScopeFromScope('custom-scope dm')).toBe('dm');
    });

    it('handles whitespace-separated and multi-space inputs (RFC 6749 §3.3)', () => {
      expect(roleScopeFromScope('  viewer  ')).toBe('viewer');
      expect(roleScopeFromScope('viewer\tdm')).toBe('viewer');
      expect(roleScopeFromScope('dm  player')).toBe('player');
    });
  });

  describe('requestedRoleCeiling', () => {
    it('leaves the level to the person when no role is named', () => {
      for (const scope of [null, undefined, '', 'mcp', 'openid email']) expect(requestedRoleCeiling(scope)).toBe('dm');
    });

    it('is the highest role named, so asking for everything still leaves a choice', () => {
      expect(requestedRoleCeiling('mcp dm player viewer')).toBe('dm');
      expect(requestedRoleCeiling('viewer player')).toBe('player');
    });

    it('never exceeds a request that named only lower roles', () => {
      expect(requestedRoleCeiling('viewer')).toBe('viewer');
      expect(requestedRoleCeiling('mcp player')).toBe('player');
    });
  });

  it('grantedScope reports exactly the role that is enforced', () => {
    for (const role of ['viewer', 'player', 'dm'] as const) expect(roleScopeFromScope(grantedScope(role))).toBe(role);
  });
});
