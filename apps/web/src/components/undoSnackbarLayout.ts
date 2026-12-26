/**
 * Undo snackbar chrome offset (issue #794).
 *
 * The bar used to sit at `bottom: 24` / `z-index: 1000`, which overlapped the
 * mobile `.cf-tabbar` and ignored the device safe-area inset. Bottom clearance
 * is now: measured tab-bar content height + safe-area + keyboard inset + gap,
 * added up by `.cf-undo-snackbar` in index.css.
 *
 * Pure helpers live here so the arithmetic is unit-tested without a browser;
 * `UndoSnackbar` owns the ResizeObserver / visualViewport side effects that
 * feed these numbers into CSS variables.
 */

/**
 * Convert a measured `.cf-tabbar` border-box height into the content height
 * that can be re-added to `env(safe-area-inset-bottom)` without double-counting.
 * Hidden / absent tab bars measure as 0 and stay 0.
 */
export function tabBarContentHeightPx(
  measuredHeightPx: number,
  safeAreaBottomPx: number,
): number {
  if (measuredHeightPx <= 0) return 0;
  return Math.max(0, measuredHeightPx - Math.max(0, safeAreaBottomPx));
}

/**
 * Pixels of the layout viewport covered by the on-screen keyboard (or other
 * visualViewport shrinkage). `offsetTop` accounts for iOS URL-bar / pinch
 * scroll so a shrunk-but-scrolled viewport does not under-clear.
 */
export function keyboardInsetFromVisualViewport(input: {
  layoutViewportHeightPx: number;
  visualViewportHeightPx: number;
  visualViewportOffsetTopPx: number;
}): number {
  return Math.max(
    0,
    input.layoutViewportHeightPx -
      input.visualViewportHeightPx -
      input.visualViewportOffsetTopPx,
  );
}
