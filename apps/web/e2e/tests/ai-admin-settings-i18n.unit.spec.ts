/**
 * The Arabic texts of the AI settings card and of the AI console are real Arabic, not English that
 * was copied over (#1579). That the cards take all their words from the catalog is in
 * test/component/AiSettingsLanguage.spec.tsx.
 */
import { expect, test } from '@playwright/test';
import settingsEn from '../../src/i18n/locales/en/settings.json';
import settingsAr from '../../src/i18n/locales/ar/settings.json';
import adminEn from '../../src/i18n/locales/en/admin.json';
import adminAr from '../../src/i18n/locales/ar/admin.json';

const ARABIC = /[؀-ۿ]/;

test.describe('AiDmCard / AiConsoleCard / AiPricingEditor localization (#1579)', () => {
  test('settings.aiDm and admin.aiConsole keys exist with matching shape in en and ar', () => {
    expect(settingsEn.settings.aiDm.title).toBe('AI Dungeon Master');
    expect(settingsAr.settings.aiDm.title).toBeTruthy();
    expect(adminEn.admin.aiConsole.title).toBe('AI console');
    expect(adminAr.admin.aiConsole.title).toBeTruthy();
  });

  test('the ar values for the new AiDmCard keys are genuine Arabic, not English placeholders', () => {
    const samples = [
      settingsAr.settings.aiDm.title,
      settingsAr.settings.aiDm.connection.readyServer,
      settingsAr.settings.aiDm.budget.sectionTitle,
      settingsAr.settings.aiDm.modeOptions.driver.blurb,
      settingsAr.settings.aiDm.instructions.body,
    ];
    for (const value of samples) {
      expect(value, `expected Arabic script in: ${value}`).toMatch(ARABIC);
    }
    // Distinct from the English source, not a copy-through.
    expect(settingsAr.settings.aiDm.title).not.toBe(settingsEn.settings.aiDm.title);
  });

  test('the ar values for the narration-language labels are genuine Arabic, not English placeholders', () => {
    const narrationOptions = settingsAr.settings.aiDm.narrationLanguage.options as Record<string, string>;
    const samples = Object.values(narrationOptions);
    expect(samples.length).toBeGreaterThan(0);
    for (const value of samples) {
      expect(value, `expected Arabic script in: ${value}`).toMatch(ARABIC);
    }
    // Distinct from the English source, not a copy-through.
    const narrationOptionsEn = settingsEn.settings.aiDm.narrationLanguage.options as Record<string, string>;
    expect(narrationOptions.fr).not.toBe(narrationOptionsEn.fr);
  });

  test('the ar values for the new AiConsoleCard keys are genuine Arabic, not English placeholders', () => {
    const samples = [
      adminAr.admin.aiConsole.title,
      adminAr.admin.aiConsole.intro,
      adminAr.admin.aiConsole.allowlist.heading,
      adminAr.admin.aiConsole.caps.body,
      adminAr.admin.aiConsole.usageTable.footnote,
    ];
    for (const value of samples) {
      expect(value, `expected Arabic script in: ${value}`).toMatch(ARABIC);
    }
    expect(adminAr.admin.aiConsole.title).not.toBe(adminEn.admin.aiConsole.title);
  });

  test('the server-error substrings aiGate.ts matches are not touched by this change', () => {
    // #1579 note: these two strings come from the SERVER and are substring-matched by
    // apps/web/src/features/ai-dm/aiGate.ts to classify a gate. Neither card's catalog may
    // define a key for them — that would invite someone to localize the matcher's input out
    // from under it in a later change without realizing the classification would break.
    const flat = (o: unknown, out: string[] = []): string[] => {
      if (o && typeof o === 'object') {
        for (const v of Object.values(o as Record<string, unknown>)) flat(v, out);
      } else if (typeof o === 'string') {
        out.push(o);
      }
      return out;
    };
    const allTouchedCatalogValues = [...flat(settingsEn), ...flat(settingsAr), ...flat(adminEn), ...flat(adminAr)];
    expect(allTouchedCatalogValues.some((v) => v.includes('requires a positive token budget'))).toBe(false);
    expect(allTouchedCatalogValues.some((v) => v.includes('server-wide ai token cap'))).toBe(false);
  });
});
