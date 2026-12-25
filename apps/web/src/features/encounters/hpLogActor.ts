/** Combat-log actor for HP/death patches (issues #620, #494). Omit self-attribution. */
export function hpLogActorId(actorCombatantId: number | undefined | null, targetCombatantId: number): number | undefined {
  if (actorCombatantId == null || actorCombatantId === targetCombatantId) return undefined;
  return actorCombatantId;
}

/**
 * Attach the combat-log actor to an HP patch — but only for a DM (issue #1478).
 *
 * `actorId` is a DM-authored field: the server 403s ANY non-DM patch that carries it, so
 * that a player cannot spoof who dealt the damage. Sending it as a player was therefore
 * fatal — and it fired whenever the current-turn combatant differed from the target, i.e.
 * a player applying damage to their own character on anyone else's turn (~half the time,
 * depending on initiative).
 *
 * Dropping the field costs nothing, because it is redundant on the player path: the
 * server's tri-state `actorId` contract (encounters.service.ts `resolveCombatLogActor`)
 * falls back to the current-turn combatant when `actorId` is OMITTED — the identical
 * attribution the client was trying to send. So the log line is unchanged; only the 403
 * goes away.
 *
 * Deliberately gated client-side rather than having the server ignore a redundant value:
 * the client's `currentCombatantId` is a cached read, so an "actorId === current turn"
 * leniency rule on the server would still 403 whenever the turn advanced between render
 * and request — trading a deterministic bug for a rare, racy one.
 */
export function hpPatchWithActor(
  patch: Record<string, unknown>,
  actorCombatantId: number | undefined | null,
  targetCombatantId: number,
  canAttributeActor: boolean,
): Record<string, unknown> {
  if (!canAttributeActor) return patch;
  const actorId = hpLogActorId(actorCombatantId, targetCombatantId);
  return actorId != null ? { ...patch, actorId } : patch;
}

export const HP_LOG_PATCH_KEYS = new Set(['hpDelta', 'hpSet', 'hpTemp']);
