/** What the dice of a roll are, from its text and its result. The dice in the air are in test/component/DiceRollFlight.spec.tsx. */
import { expect, test } from '@playwright/test';
import { expandDiceSidesFromExpr, parseDiceGroupsFromExpr } from '../../src/lib/parseDiceSidesFromExpr';
import { buildOverlayDice } from '../../src/components/DiceRollOverlay';

test.describe('parseDiceSidesFromExpr (issue #1352)', () => {
  test('expands dice groups in expression order', () => {
    expect(parseDiceGroupsFromExpr('2d6+1d20')).toEqual([
      { count: 2, sides: 6 },
      { count: 1, sides: 20 },
    ]);
    expect(expandDiceSidesFromExpr('2d6+1d20')).toEqual([6, 6, 20]);
    expect(expandDiceSidesFromExpr('2d20kh1+3')).toEqual([20, 20]);
    expect(expandDiceSidesFromExpr('+5')).toEqual([]);
  });

  test('implicit die counts match server-accepted grammar', () => {
    expect(expandDiceSidesFromExpr('d20')).toEqual([20]);
    expect(expandDiceSidesFromExpr('d6+2')).toEqual([6]);
    expect(expandDiceSidesFromExpr('2d6+d8')).toEqual([6, 6, 8]);
  });
});

test.describe('buildOverlayDice (issue #1352)', () => {
  test('marks dropped dice on advantage settle', () => {
    const dice = buildOverlayDice([20, 20], [14, 18], [false, true]);
    expect(dice).toHaveLength(2);
    expect(dice[0].kept).toBe(false);
    expect(dice[1].kept).toBe(true);
    expect(dice[1].value).toBe(18);
  });
});
