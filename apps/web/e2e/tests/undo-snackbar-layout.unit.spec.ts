/**
 * What the "Undo" bar measures of the phone's page strip and keyboard (#794). The real
 * picture is in undo-snackbar-mobile.spec.ts, the measuring in
 * test/component/UndoSnackbarPlace.spec.tsx.
 */
import { expect, test } from '@playwright/test';
import {
  keyboardInsetFromVisualViewport,
  tabBarContentHeightPx,
} from '../../src/components/undoSnackbarLayout';

test.describe('undo snackbar measurements (issue #794)', () => {
  test('tabBarContentHeightPx subtracts safe-area so CSS can re-add env() without double-counting', () => {
    // Measured border-box already includes the tab bar's safe-area padding.
    expect(tabBarContentHeightPx(82, 34)).toBe(48);
    expect(tabBarContentHeightPx(0, 34)).toBe(0);
    expect(tabBarContentHeightPx(56, 0)).toBe(56);
  });

  test('keyboard inset accounts for visualViewport height and offsetTop', () => {
    expect(
      keyboardInsetFromVisualViewport({
        layoutViewportHeightPx: 800,
        visualViewportHeightPx: 500,
        visualViewportOffsetTopPx: 20,
      }),
    ).toBe(280);
    expect(
      keyboardInsetFromVisualViewport({
        layoutViewportHeightPx: 800,
        visualViewportHeightPx: 800,
        visualViewportOffsetTopPx: 0,
      }),
    ).toBe(0);
  });
});
