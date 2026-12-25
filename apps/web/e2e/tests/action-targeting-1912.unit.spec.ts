import { expect, test } from '@playwright/test';
import { legalTargets } from '../../src/features/encounters/ActionUseFlow';
import { MAP_PING_TAP_SLOP_PX, mapPingTapExceededSlop } from '../../src/features/encounters/mapPingTap';
import type { Combatant } from '@campfire/schema';

test('legal targets are shared for player characters and monster actors', () => {
  const combatants = [
    { id: 1, kind: 'character', name: 'Nyx' },
    { id: 2, kind: 'monster', name: 'Bandit' },
    { id: 3, kind: 'npc', name: 'Guide' },
  ] as unknown as Combatant[];

  expect(legalTargets(combatants, 1, 'enemy').map((combatant) => combatant.id)).toEqual([2, 3]);
  expect(legalTargets(combatants, 2, 'enemy').map((combatant) => combatant.id)).toEqual([1]);
});

test('movable target touch jitter stays a target tap inside the shared CSS-pixel slop', () => {
  expect(mapPingTapExceededSlop({ clientX: 100, clientY: 200 }, 100 + MAP_PING_TAP_SLOP_PX - 1, 200)).toBe(false);
  expect(mapPingTapExceededSlop({ clientX: 100, clientY: 200 }, 100 + MAP_PING_TAP_SLOP_PX + 1, 200)).toBe(true);
});
