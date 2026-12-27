import { expect, test } from '@playwright/test';
import { sheetText } from '../lib/sheetText';
import {
  hpDeltaLabel,
  hpFullHealLabel,
  saveProficiencyLabel,
  skillProficiencyLabel,
} from '../../src/features/characters/characterSheetA11y';

/**
 * Issue #448 — character sheet accessible-name vocabulary.
 *
 * Pins unique skill/save/XP/HP names so proficiency toggles never collapse to
 * “○” and HP deltas always include character context.
 */

test.describe('character sheet a11y vocabulary (issue #448)', () => {
  test('save proficiency labels are unique per ability and expose selected state', () => {
    expect(saveProficiencyLabel(sheetText, 'STR', false)).toMatch(/STR save proficiency/i);
    expect(saveProficiencyLabel(sheetText, 'STR', true)).toMatch(/selected/i);
    expect(saveProficiencyLabel(sheetText, 'DEX', false)).not.toBe(saveProficiencyLabel(sheetText, 'STR', false));
    expect(saveProficiencyLabel(sheetText, 'WIS', true)).not.toBe(saveProficiencyLabel(sheetText, 'WIS', false));
  });

  test('skill proficiency labels include the skill name and current rank', () => {
    expect(skillProficiencyLabel(sheetText, 'Athletics', 'none')).toMatch(/Athletics proficiency, not proficient/i);
    expect(skillProficiencyLabel(sheetText, 'Stealth', 'expertise')).toMatch(/Stealth proficiency, expertise/i);
    expect(skillProficiencyLabel(sheetText, 'Athletics', 'none')).not.toBe(skillProficiencyLabel(sheetText, 'Acrobatics', 'none'));
  });

  test('XP award exposes a persistent label and help (not placeholder-only)', () => {
    const label = sheetText('characterSheet.xp.amount');
    const help = sheetText('characterSheet.xp.amountHelp');
    expect(label).toMatch(/XP/i);
    expect(help.length).toBeGreaterThan(label.length);
    expect(help).toMatch(/experience|award|remove/i);
  });

  test('HP delta and full-heal labels include character name and current/max', () => {
    const delta = hpDeltaLabel(sheetText, 'Aria', -1, 12, 30);
    expect(delta).toMatch(/Aria/);
    expect(delta).toMatch(/HP by 1/);
    expect(delta).toMatch(/12 of 30/);
    expect(hpDeltaLabel(sheetText, 'Aria', 5, 12, 30)).not.toBe(hpDeltaLabel(sheetText, 'Borin', 5, 12, 30));
    expect(hpFullHealLabel(sheetText, 'Aria', 30)).toMatch(/Full heal Aria to 30 HP/);
  });
});
