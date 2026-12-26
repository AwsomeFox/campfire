/**
 * How high the "Undo" bar stands above the phone's page strip, edge and keyboard (#794). The real
 * picture is in undo-snackbar-mobile.spec.ts, the measuring in
 * test/component/UndoSnackbarPlace.spec.tsx.
 */
import { expect, test } from '@playwright/test';
import {
  DEFAULT_SNACKBAR_GAP_PX,
  UNDO_HIT_TARGET_PX,
  computeUndoSnackbarBottomPx,
  keyboardInsetFromVisualViewport,
  tabBarContentHeightPx,
} from '../../src/components/undoSnackbarLayout';

test.describe('undo snackbar bottom offset math (issue #794)', () => {
  test('sums measured tab-bar content, safe-area, keyboard inset, and gap', () => {
    expect(
      computeUndoSnackbarBottomPx({
        tabBarContentHeightPx: 48,
        safeAreaBottomPx: 34,
        keyboardInsetPx: 0,
      }),
    ).toBe(48 + 34 + DEFAULT_SNACKBAR_GAP_PX);

    expect(
      computeUndoSnackbarBottomPx({
        tabBarContentHeightPx: 48,
        safeAreaBottomPx: 34,
        keyboardInsetPx: 280,
        gapPx: 8,
      }),
    ).toBe(48 + 34 + 280 + 8);
  });

  test('desktop (no tab bar) still clears the safe-area inset alone', () => {
    expect(
      computeUndoSnackbarBottomPx({
        tabBarContentHeightPx: 0,
        safeAreaBottomPx: 34,
        keyboardInsetPx: 0,
      }),
    ).toBe(34 + DEFAULT_SNACKBAR_GAP_PX);
  });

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

  test('hit-target constant stays at the 44px platform minimum', () => {
    expect(UNDO_HIT_TARGET_PX).toBe(44);
  });
});
