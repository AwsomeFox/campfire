import { expect, test } from '@playwright/test';
import type { CharacterStatus, EncounterWithCombatants } from '@campfire/schema';
import { charactersLeftOut } from '../../src/features/encounters/charactersInFight';

const statuses: CharacterStatus[] = ['active', 'draft', 'dead', 'retired', 'inactive'];
const characters = [...statuses, 'draft' as const].map((status, i) => ({ id: i + 1, status }));
const fight = (status: EncounterWithCombatants['status']) => ({ status, combatants: [{ characterId: 6 }, { characterId: null }] });
const ids = (status: EncounterWithCombatants['status']) => charactersLeftOut(characters, fight(status)).map((c) => c.id);

test('names drafts, and active characters while a fight is prepared (issue #2323)', () => {
  expect(ids('preparing')).toEqual([1, 2]);
  expect(ids('running')).toEqual([2]);
  expect(ids('ended')).toEqual([]);
});
