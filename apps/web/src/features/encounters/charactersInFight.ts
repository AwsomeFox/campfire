import type { Character, EncounterWithCombatants } from '@campfire/schema';
import { api, API } from '../../lib/api';

/** Add characters to a fight. The server takes name, hit points and the rest from each sheet. */
export async function addCharactersToFight(encounterId: number, characters: ReadonlyArray<Pick<Character, 'id'>>): Promise<void> {
  for (const { id } of characters) {
    await api.post(`${API}/encounters/${encounterId}/combatants`, { kind: 'character', characterId: id });
  }
}

/**
 * Characters a DM may be missing in a fight (issue #2323). Drafts are never added by themselves.
 * While the fight is being prepared this also names active characters: one finished after the
 * fight was made is no longer a draft, but it is not in the fight either.
 */
export function charactersLeftOut<T extends Pick<Character, 'id' | 'status'>>(
  characters: readonly T[],
  encounter: Pick<EncounterWithCombatants, 'status'> & { combatants: ReadonlyArray<{ characterId: number | null }> },
): T[] {
  if (encounter.status === 'ended') return [];
  const inFight = new Set(encounter.combatants.map((c) => c.characterId));
  return characters.filter(
    (c) => !inFight.has(c.id) && (c.status === 'draft' || (c.status === 'active' && encounter.status === 'preparing')),
  );
}
