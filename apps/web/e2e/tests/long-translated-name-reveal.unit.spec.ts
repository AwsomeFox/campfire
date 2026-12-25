/**
 * Issue #632 — Long translated names full-text reveal and accessible truncation.
 *
 * The CSS lets a cut name unfold on hover, focus and touch, and lets a dialog wrap it. That the full
 * name is on the page: test/component/ListCards.spec.tsx.
 */
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '../..');
const INDEX_CSS = resolve(ROOT, 'src/index.css');

test.describe('Long translated name reveal & accessible truncation (issue #632)', () => {
  test('CSS defines .cf-name-reveal for focus/hover/touch reveal and responsive text wrapping', () => {
    const css = readFileSync(INDEX_CSS, 'utf8');
    expect(css).toMatch(/\.cf-name-reveal\s*\{/);
    expect(css).toMatch(/\.cf-name-reveal:focus/);
    expect(css).toMatch(/\.cf-name-reveal:focus-visible/);
    expect(css).toMatch(/\.cf-name-reveal:active/);
    expect(css).toMatch(/\.cf-name-reveal:hover/);
    expect(css).toMatch(/@media\s*\(\s*hover:\s*none\s*\)\s*and\s*\(\s*pointer:\s*coarse\s*\)/);
    expect(css).toMatch(/overflow:\s*visible/);
    expect(css).toMatch(/white-space:\s*normal/);
    expect(css).toMatch(/word-break:\s*break-word/);
    expect(css).toMatch(/overflow-wrap:\s*anywhere/);
  });

  test('dialog CSS enforces overflow-wrap: anywhere for 200-400% zoom and long names', () => {
    const css = readFileSync(INDEX_CSS, 'utf8');
    expect(css).toMatch(/\.dialog-title,\s*\n?\.dialog-body[\s\S]*?overflow-wrap:\s*anywhere/);
  });
});
