import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Issue #871 — campaign-wide `dangerLevel` was displayed beside live encounter/
 * session/location state with no explanation, so users could not tell whether it
 * meant campaign tone, current threat, encounter difficulty, or content/safety
 * severity. This spec holds the text to that: the English entry states the definition and names
 * the three things it is NOT, and the Arabic one is a real translation. The chip on the campaign
 * home page is tested in `test/component/CampaignHomeCards.spec.tsx`, the edit form in the
 * browser by `dashboard-campaign-editor.spec.ts`.
 */

const ROOT = resolve(__dirname, '../..');
const EN = resolve(ROOT, 'src/i18n/locales/en/glossary.json');
const AR = resolve(ROOT, 'src/i18n/locales/ar/glossary.json');

type GlossaryCatalog = {
  glossary: { terms: Record<string, { label: string; short: string; definition: string }> };
};

function loadCatalog(path: string): GlossaryCatalog {
  return JSON.parse(readFileSync(path, 'utf8')) as GlossaryCatalog;
}

test.describe('campaign danger level contextual help (#871)', () => {
  test('the glossary definition names object/timeframe/owner and the three things it is not', () => {
    const en = loadCatalog(EN);
    const term = en.glossary.terms.dangerLevel;
    expect(term, 'en glossary.terms.dangerLevel').toBeTruthy();
    expect(term.label).toBe('Campaign danger level');
    // Object + timeframe: the whole campaign, persistent until the DM changes it —
    // not a single scene/session/encounter's live state.
    expect(term.definition).toMatch(/whole campaign/i);
    expect(term.definition).toMatch(/DM-set|DM changes/i);
    // Explicitly distinguished from the three things named in the issue.
    expect(term.definition).toMatch(/encounter difficulty/i);
    expect(term.definition).toMatch(/HP band/i);
    expect(term.definition).toMatch(/Session Zero/i);
  });

  test('English and Arabic glossary entries exist and Arabic is a real translation, not a passthrough', () => {
    const en = loadCatalog(EN);
    const ar = loadCatalog(AR);
    const enTerm = en.glossary.terms.dangerLevel;
    const arTerm = ar.glossary.terms.dangerLevel;
    expect(arTerm, 'ar glossary.terms.dangerLevel').toBeTruthy();
    expect(arTerm.label).toBeTruthy();
    expect(arTerm.short).toBeTruthy();
    expect(arTerm.definition).toBeTruthy();
    // Not an English passthrough: real Arabic text, and none of the three fields
    // are byte-identical to their English counterpart.
    expect(arTerm.label).not.toBe(enTerm.label);
    expect(arTerm.short).not.toBe(enTerm.short);
    expect(arTerm.definition).not.toBe(enTerm.definition);
    const arabicPattern = /[؀-ۿ]/;
    expect(arTerm.label).toMatch(arabicPattern);
    expect(arTerm.short).toMatch(arabicPattern);
    expect(arTerm.definition).toMatch(arabicPattern);
  });
});
