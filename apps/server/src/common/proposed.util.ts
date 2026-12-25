import { ForbiddenException } from '@nestjs/common';
import type { RequestUser } from './user.types';

/** `?proposed=true` (or `1`) query param check for the propose-instead-of-write flow. */
export function isProposed(value: string | undefined): boolean {
  return value === 'true' || value === '1';
}

/**
 * Server-enforced write-mode gate for every proposal-capable write controller
 * (issue #158). Given the authenticated request user and the caller-supplied
 * `?proposed=` query flag, returns whether the write must be routed through the
 * proposal queue (true) or applied directly (false).
 *
 * The decision is driven by the token's server-side `writeScope`, NOT just the
 * voluntary flag:
 *  - writeScope 'none'    → 403: the token is read-only, no write (direct or
 *                           proposed) is allowed.
 *  - writeScope 'propose' → FORCED to propose (returns true) regardless of the
 *                           `?proposed=` flag — the token can never write canon
 *                           directly, even if it omits the flag.
 *  - writeScope 'direct'  → honors the flag (isProposed), i.e. the pre-#158
 *                           behavior — the opt-in proposal path.
 *  - no tokenContext (session cookie / dev-auth) → honors the flag, unchanged.
 *
 * Centralizing here (plus the WriteModeGuard backstop for non-proposable write
 * endpoints) keeps every write controller honoring the token's write authority
 * without per-controller drift.
 */
export function requireWriteMode(user: RequestUser, proposed: unknown): boolean {
  const writeScope = user.tokenContext?.writeScope;
  if (writeScope === 'none') {
    throw new ForbiddenException('This token is read-only and cannot perform writes');
  }
  if (writeScope === 'propose') return true; // forced down the proposal path — flag ignored
  // REST passes the raw `?proposed=` query string; MCP passes a boolean tool arg
  // (typed `unknown` off the JSON-RPC payload). Both collapse to "did the caller
  // ask to propose?".
  if (typeof proposed === 'boolean') return proposed;
  return isProposed(typeof proposed === 'string' ? proposed : undefined);
}

/**
 * For decisions that must come from a person signed in to Campfire: answering the AI DM's
 * waiting changes, choosing its mode, and switching approval on or off. Refuses every token,
 * whatever its level, personal or from a connected app: an AI may be the one holding it.
 */
export function assertSignedInPerson(user: RequestUser): void {
  if (user.tokenContext) {
    throw new ForbiddenException(
      'Only a person signed in to Campfire may do this. Tokens and connected apps cannot.',
    );
  }
}

/**
 * Making someone a DM, for good or for a while, is for a signed-in person only. Otherwise a
 * token could make an account it controls a DM and sign in with that account, and so get
 * round {@link assertSignedInPerson}. Tokens may still add players and viewers, and demote
 * or remove members. Creating, cloning or importing a campaign is not affected: there the
 * token's own user becomes the DM.
 */
export function assertMayGiveDmRole(user: RequestUser): void {
  if (user.tokenContext) {
    throw new ForbiddenException(
      'Only a person signed in to Campfire may make someone a DM. Tokens and connected apps cannot.',
    );
  }
}

/**
 * Guard for a write with NO proposal path (direct-only mutations: HP/XP tweaks,
 * combat, dice, campaign settings, etc.). A 'propose'-mode token can't route
 * these through review, so — like the WriteModeGuard does for the equivalent REST
 * endpoints — the safe answer is to reject rather than let the write land
 * directly. A 'none' token is rejected too; 'direct' tokens and sessions pass.
 * Used on the MCP surface, where tools call services directly (bypassing the
 * HTTP WriteModeGuard) and so must enforce write-mode themselves (issue #158).
 */
export function assertDirectWriteAllowed(user: RequestUser): void {
  const writeScope = user.tokenContext?.writeScope;
  if (writeScope === 'none') {
    throw new ForbiddenException('This token is read-only and cannot perform writes');
  }
  if (writeScope === 'propose') {
    throw new ForbiddenException(
      'This token may only submit proposals; this action has no proposal path and cannot be performed directly',
    );
  }
}
