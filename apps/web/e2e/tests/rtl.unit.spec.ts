/**
 * Written text and the timeline turn around with the direction of the page (#628): their rules must
 * not name left or right. The direction itself is in test/component/ReadingDirection.spec.tsx.
 */
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const INDEX_CSS = resolve(__dirname, '../../src/index.css');

test('markdown prose and timeline use logical layout properties', () => {
  const css = readFileSync(INDEX_CSS, 'utf8');
  expect(css).toMatch(/\.cf-timeline\s*\{[^}]*border-inline-start/);
  expect(css).toMatch(/\.cf-prose ul,\s*\n\.cf-prose ol\s*\{[^}]*padding-inline-start/);
  expect(css).toMatch(/\.cf-prose blockquote\s*\{[^}]*border-inline-start/);
  expect(css).toMatch(/\.cf-prose blockquote\s*\{[^}]*padding-inline-start/);
});
