import { and, eq, inArray } from 'drizzle-orm';
import type { Combatant } from '@campfire/schema';
import type { DrizzleDb } from '../../db/db.module';
import { npcs } from '../../db/schema';
import { UNKNOWN_COMBATANT_LABEL } from './encounters.logic';

/**
 * The combatants whose identity a non-DM must not learn: linked to a currently hidden NPC,
 * directly or as an unlinked duplicate (#374). Every non-DM combat reply asks this one rule.
 */
export function hiddenIdentityCombatantIds(
  db: Pick<DrizzleDb, 'select'>,
  rows: ReadonlyArray<{ id: number; npcId: number | null; npcIdentitySourceId?: number | null }>,
): Set<number> {
  const npcIdsOf = (row: (typeof rows)[number]) => [row.npcId, row.npcIdentitySourceId].filter((id): id is number => id != null);
  const linkedNpcIds = [...new Set(rows.flatMap(npcIdsOf))];
  if (linkedNpcIds.length === 0) return new Set();
  const hidden = new Set(
    db
      .select({ id: npcs.id })
      .from(npcs)
      .where(and(inArray(npcs.id, linkedNpcIds), eq(npcs.hidden, true)))
      .all()
      .map((r) => r.id),
  );
  return new Set(rows.filter((row) => npcIdsOf(row).some((id) => hidden.has(id))).map((row) => row.id));
}

/** What a non-DM sees of such a combatant: its place in the fight, not who it is. */
export function withHiddenIdentity(c: Combatant): Combatant {
  return { ...c, npcId: null, npcDispositionSnapshot: null, name: UNKNOWN_COMBATANT_LABEL };
}
