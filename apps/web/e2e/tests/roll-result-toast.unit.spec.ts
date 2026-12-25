import { expect, test } from '@playwright/test';
import type { DiceRoll } from '@campfire/schema';
import { looksLikeDamageRoll } from '../../src/lib/looksLikeDamageRoll';

function roll(partial: Partial<DiceRoll> & Pick<DiceRoll, 'expr' | 'total'>): Pick<DiceRoll, 'expr' | 'total' | 'label'> {
  return partial;
}

test.describe('looksLikeDamageRoll (issue #1315)', () => {
  test('positive non-d20 dice expression is damage-suitable', () => {
    expect(looksLikeDamageRoll(roll({ expr: '2d6+4', total: 11 }))).toBe(true);
    expect(looksLikeDamageRoll(roll({ expr: '1d8', total: 5 }))).toBe(true);
  });

  test('d20 expressions are not damage-suitable', () => {
    expect(looksLikeDamageRoll(roll({ expr: '1d20+5', total: 18 }))).toBe(false);
    expect(looksLikeDamageRoll(roll({ expr: '2d20kh1+3', total: 22 }))).toBe(false);
  });

  test('zero or negative totals are not damage-suitable', () => {
    expect(looksLikeDamageRoll(roll({ expr: '1d4-1', total: 0 }))).toBe(false);
    expect(looksLikeDamageRoll(roll({ expr: '2d6', total: -1 }))).toBe(false);
  });

  test('explicit damage label qualifies even when expr is ambiguous', () => {
    expect(
      looksLikeDamageRoll(
        roll({ expr: '2d6+4', total: 9, label: 'Brixi · Greatsword damage' }),
      ),
    ).toBe(true);
  });

  test('flat modifier-only expressions are not damage-suitable', () => {
    expect(looksLikeDamageRoll(roll({ expr: '+3', total: 3 }))).toBe(false);
  });

  // Issue #1904 review finding (codex): a non-5e ruleset's individual initiative die (e.g.
  // Starforged's 1d6) is a positive, non-d20, non-"heal"/"cure"-labeled expression — exactly
  // what this heuristic treats as damage-suitable. This is NOT a bug in the heuristic to
  // patch with an "initiative" label check (that only moves the same guess one word along
  // for the next non-d20 roll kind); it is the reason ShowRollOptions.applyDisabled exists to
  // bypass this heuristic structurally at the call site instead. This test documents the gap
  // the structural fix protects against, not a desired outcome to "fix" here.
  test('a non-d20 initiative roll is misread as damage-suitable by the heuristic alone — this is exactly why callers that know better must bypass it via applyDisabled, not a smarter label match', () => {
    expect(looksLikeDamageRoll(roll({ expr: '1d6', total: 4, label: 'Zephyr · Initiative' }))).toBe(true);
  });
});
