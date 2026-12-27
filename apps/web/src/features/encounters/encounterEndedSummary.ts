/**
 * End-of-combat summary tallies (issue #492).
 *
 * "Fallen" previously used `isDown` (hpCurrent <= 0 / hpBand === 'down'), which
 * conflated genuinely dead/defeated creatures with stabilizable dying/stable PCs.
 * Split into Dead (defeated) vs Downed (still recoverable characters).
 */

import { isCombatantDown } from '@campfire/schema';

export type SummaryCombatant = {
  name: string;
  kind: 'character' | 'monster' | 'npc';
  hpCurrent?: number | null;
  hpMax?: number | null;
  hpBand?: string | null;
  deathState?: 'none' | 'dying' | 'stable' | 'dead' | string | null;
  hidden?: boolean;
};

/**
 * Dead / defeated for the summary tally:
 * - characters with `deathState === 'dead'`
 * - monsters/NPCs that are down (they don't roll death saves)
 */
export function isDead(c: SummaryCombatant): boolean {
  if (c.deathState === 'dead') return true;
  if (c.kind !== 'character' && isCombatantDown(c)) return true;
  return false;
}

/**
 * A character who is down but not dead (dying, stable, or 0 HP without a dead flag).
 * Monsters/NPCs are never "downed" in this sense — they count as dead when down.
 */
export function isDowned(c: SummaryCombatant): boolean {
  return c.kind === 'character' && isCombatantDown(c) && c.deathState !== 'dead';
}

export function endedSummaryTallies<T extends SummaryCombatant>(combatants: T[]): {
  dead: T[];
  downed: T[];
  survivors: T[];
} {
  const dead = combatants.filter(isDead);
  const downed = combatants.filter(isDowned);
  const survivors = combatants.filter((c) => !isDead(c) && !isDowned(c));
  return { dead, downed, survivors };
}
