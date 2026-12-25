/**
 * The title of a page header uses the display typeface tokens (issue #1714). How the header
 * lays out, its 44px targets and its menu are in page-header-responsive.spec.ts (#707).
 */
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const INDEX_CSS = resolve(__dirname, '../../src/index.css');

test('PageHeader title uses canonical display typeface and weight tokens (issue #1714)', () => {
  const css = readFileSync(INDEX_CSS, 'utf8');
  expect(css).toMatch(/\.cf-page-header__title\s*\{[\s\S]*?font-family:\s*var\(--font-display\)/s);
  expect(css).toMatch(/\.cf-page-header__title\s*\{[\s\S]*?font-weight:\s*var\(--font-display-weight\)/s);
  expect(css).toMatch(/\.cf-page-header__title\s*\{[\s\S]*?letter-spacing:\s*-0\.02em/s);
  expect(css).toMatch(/\.cf-page-header--card\s+\.cf-page-header__title\s*\{[\s\S]*?font-weight:\s*var\(--font-display-weight\)/s);
});
