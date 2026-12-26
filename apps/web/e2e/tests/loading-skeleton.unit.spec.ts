/**
 * When a part of the page shows a placeholder, itself or nothing (#677). The placeholders are in
 * test/component/LoadingPlaceholders.spec.tsx and loading-skeleton.spec.ts.
 */
import { expect, test } from '@playwright/test';
import { conditionalRegionPhase } from '../../src/components/loadingSkeletonState';

test('loading → placeholder, resolved-off → hidden, resolved-on → content', () => {
  expect(conditionalRegionPhase(true, false)).toBe('loading');
  expect(conditionalRegionPhase(true, true)).toBe('loading');
  expect(conditionalRegionPhase(false, false)).toBe('ready-hidden');
  expect(conditionalRegionPhase(false, true)).toBe('ready-visible');
});
