/**
 * The address of a combatant change is built from the ids that the caller gives (#1992). That a
 * row sends its last edit to the fight that it was in, also while the page moves to another one,
 * is in test/component/RunSessionPage.liveFight.spec.tsx.
 */
import { expect, test } from '@playwright/test';
import { combatantPatchUrl } from '../../src/features/encounters/combat/combatantPatchUrl';

test('combatantPatchUrl builds the URL from its own encounterId/combatantId parameters only', () => {
  expect(combatantPatchUrl('https://x', 5, 10)).toBe('https://x/encounters/5/combatants/10');
  expect(combatantPatchUrl('https://x', 6, 10)).toBe('https://x/encounters/6/combatants/10');
});
