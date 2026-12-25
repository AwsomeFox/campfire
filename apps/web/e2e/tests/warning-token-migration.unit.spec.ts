/**
 * Warnings use `--color-warning`, not raw amber (issue #2161).
 *
 * These pairs of border and background were the raw form of a warning box. They must not come
 * back in any file, so this looks through the whole source and does not care where the code
 * lives. It cannot tell whether a class really paints: `warning-token-cascade.spec.ts` measures
 * that in a browser. Other uses of amber (text, dark tints, decoration) are fine.
 */
import { expect, test } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const SRC = resolve(__dirname, '../../src');
const RAW_WARNING =
  /border-amber-500\/(?:30|35|40) bg-(?:amber-500\/(?:5|10)|neutral-900\/90)(?!\d)|border-amber-500\/50|border border-amber-500\/30 rounded p-2\.5/g;

/** Places that were never moved, most of them because a card's own style would win (#2161). */
const NOT_MOVED: Record<string, number> = {
  'components/StaleWriteConflict.tsx': 1,
  'features/admin/CampaignAuditPage.tsx': 1,
  'features/ai-dm/DraftWithAiButton.tsx': 1,
  'features/sessions/SessionsPage.tsx': 1,
};

test('no new warning box uses raw amber', () => {
  const found: Record<string, number> = {};
  for (const path of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    if (!path.endsWith('.tsx')) continue;
    const count = readFileSync(join(SRC, path), 'utf8').match(RAW_WARNING)?.length;
    if (count) found[path.split('\\').join('/')] = count;
  }
  expect(found).toEqual(NOT_MOVED);
});

test('--color-warning itself stays defined', () => {
  expect(readFileSync(join(SRC, 'index.css'), 'utf8')).toMatch(/--color-warning:\s*#d97706/);
});
