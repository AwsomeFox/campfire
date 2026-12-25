import { focusProgrammatically } from '../../../app/routeFocus';
import { scrollBehavior } from '../../../lib/prefersReducedMotion';

/**
 * Start and Show to players both remove the button that was pressed. Without a new home,
 * keyboard focus falls to the page.
 */
export function focusFightTitle() {
  const title = document.querySelector<HTMLElement>('.cf-vtt-title-text');
  if (title) focusProgrammatically(title);
}

/** True on a phone, where the whole fight scrolls (index.css) and not only its panel. */
export function fightPageScrolls(): boolean {
  const shell = document.querySelector('.cf-vtt');
  return shell != null && getComputedStyle(shell).overflowY === 'auto';
}

/** Scrolls the cockpit's panel to an element, if it is not showing there, and nothing around it. */
export function scrollPanelBodyTo(elementId: string) {
  const el = document.getElementById(elementId);
  const body = el?.closest('.cf-vtt-panel-body');
  if (!el || !body) return;
  const at = el.getBoundingClientRect();
  const within = body.getBoundingClientRect();
  if (at.top >= within.top && at.top < within.bottom) return;
  body.scrollBy({ top: at.top - within.top, behavior: scrollBehavior() });
}
