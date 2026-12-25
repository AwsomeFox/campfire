/**
 * Issue #874 — the quick requests on the AI table add to what the player typed and never replace
 * it. The buttons themselves are tested in `test/component/AiTablePage.spec.tsx`.
 */
import { expect, test } from '@playwright/test';
import en from '../../src/i18n/locales/en/table.json';
import { appendQuickRequest } from '../../src/features/ai-dm/quickRequest';

test.describe('AI table quick actions (#874) — shortcuts into freeform, never a replacement', () => {
  test('a quick action APPENDS to a half-written action instead of erasing it', () => {
    // Review: the buttons sit directly above the composer and are enabled whenever it is
    // unlocked, so an assigning setInput() discarded whatever the player had typed on one
    // stray click, with no undo. Both texts survive; the player edits or deletes either.
    const typed = 'I creep along the wall toward the';
    const merged = appendQuickRequest(typed, en.table.quickActions.simplifyText);
    expect(merged).toContain(typed);
    expect(merged).toContain(en.table.quickActions.simplifyText);
    expect(merged.indexOf(typed)).toBeLessThan(merged.indexOf(en.table.quickActions.simplifyText));
  });

  test('a quick action on an empty composer fills it with the request alone — no stray blank lines', () => {
    for (const blank of ['', '   ', '\n\n']) {
      expect(appendQuickRequest(blank, en.table.quickActions.recapText)).toBe(en.table.quickActions.recapText);
    }
  });

  test('stacking two quick actions keeps both, so neither button undoes the other', () => {
    const once = appendQuickRequest('', en.table.quickActions.recapText);
    const twice = appendQuickRequest(once, en.table.quickActions.explainText);
    expect(twice).toContain(en.table.quickActions.recapText);
    expect(twice).toContain(en.table.quickActions.explainText);
  });
});
