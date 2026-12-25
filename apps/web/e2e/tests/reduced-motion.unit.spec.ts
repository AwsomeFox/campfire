/**
 * Reduced-motion policy contracts (issue #594).
 *
 * Source-level pins so the global CSS cannot quietly regress to the old
 * named-class-only block. Computed-style coverage lives in
 * reduced-motion.spec.ts (Playwright media emulation against the live SPA), and
 * the words that stay when motion is off in test/component/ReducedMotionStatus.spec.tsx.
 */
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { prefersReducedMotion, scrollBehavior } from '../../src/lib/prefersReducedMotion';

const ROOT = resolve(__dirname, '../../src');
const INDEX_CSS = resolve(ROOT, 'index.css');

test.describe('prefersReducedMotion helper (issue #594)', () => {
  test('maps reduce → auto scroll and no-reduce → smooth', () => {
    const prev = (globalThis as { window?: Window }).window;
    const states = [true, false] as const;
    for (const reduce of states) {
      (globalThis as { window: Window }).window = {
        matchMedia: (query: string) => ({
          matches: reduce && query.includes('prefers-reduced-motion'),
          media: query,
          addEventListener() {},
          removeEventListener() {},
          addListener() {},
          removeListener() {},
          dispatchEvent() { return false; },
          onchange: null,
        }),
      } as unknown as Window;
      expect(prefersReducedMotion()).toBe(reduce);
      expect(scrollBehavior()).toBe(reduce ? 'auto' : 'smooth');
    }
    if (prev) (globalThis as { window: Window }).window = prev;
    else delete (globalThis as { window?: Window }).window;
  });
});

test.describe('global reduced-motion CSS policy (issue #594)', () => {
  const css = readFileSync(INDEX_CSS, 'utf8');
  const reduceBlock = (() => {
    const start = css.search(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
    if (start < 0) return '';
    let depth = 0;
    for (let i = start; i < css.length; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}' && --depth === 0) return css.slice(start, i + 1);
    }
    return '';
  })();

  test('universal selector zeros animations, transitions, and scroll-behavior', () => {
    expect(reduceBlock, 'prefers-reduced-motion block must exist').toMatch(/prefers-reduced-motion\s*:\s*reduce/);
    expect(reduceBlock).toMatch(/\*\s*,\s*\*::before\s*,\s*\*::after/);
    expect(reduceBlock).toMatch(/animation:\s*none\s*!important/);
    expect(reduceBlock).toMatch(/transition:\s*none\s*!important/);
    expect(reduceBlock).toMatch(/scroll-behavior:\s*auto\s*!important/);
    expect(reduceBlock).toMatch(/html\s*\{\s*scroll-behavior:\s*auto/);
  });

  test('still lists issue #67 decorative classes so named cues stay documented', () => {
    for (const cls of [
      'cf-anim-roll',
      'cf-anim-crit',
      'cf-anim-fumble',
      'cf-anim-hp-damage',
      'cf-hp-flash-damage',
      'cf-hp-flash-heal',
      'cf-anim-ready',
      'cf-anim-levelup',
      'cf-sparkle',
      'cf-dice-roll-overlay__inner--tumble',
      'cf-dice-roll-overlay__inner--land',
    ]) {
      expect(reduceBlock, `${cls} must remain disabled under reduce`).toContain(cls);
    }
  });
});
