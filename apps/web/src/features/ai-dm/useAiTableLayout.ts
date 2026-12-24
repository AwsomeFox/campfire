/**
 * Sizes the AI table page to the space it really has.
 *
 * The page used to assume 60px of chrome and let the story take whatever its own controls left,
 * which for a DM was 32px. The chrome above it varies (phone header, safety bar, banners, check
 * requests), so it is measured, and the story's share is a floor instead of a remainder.
 */
import { useLayoutEffect, type RefObject } from 'react';

/** Share of the visible window the story always keeps. */
export const STORY_SHARE = 0.4;
/** Below this, a shorter visual viewport is browser chrome rather than a keyboard. */
const KEYBOARD_MIN_PX = 120;
/** The least the alerts strip shrinks to when nothing in it needs an answer: one line. */
const ALERTS_MIN_PX = 40;
/** Room for the note box and its buttons while someone types in the alerts strip itself. */
const ALERTS_MIN_NOTE_PX = 150;

/** Air below the buttons, so that they do not touch the strip's edge. */
const NEED_MARGIN_PX = 4;

export type AiTableMeasures = {
  windowPx: number;
  /** Height not covered by an on-screen keyboard. */
  visiblePx: number;
  /** Where the page starts, below everything stacked above it. */
  topPx: number;
  tabbarPx: number;
  /** Everything in the page except the story and the alerts strip. */
  otherPx: number;
  typingInAlerts: boolean;
  /** Down to the buttons of what is waiting: each open item's first line and its actions. */
  needPx: number;
};

export function aiTableLayout(m: AiTableMeasures) {
  const keyboardUp = m.windowPx - m.visiblePx >= KEYBOARD_MIN_PX;
  // The tab bar is fixed to the window, so a keyboard covers it.
  const bottomPx = keyboardUp ? m.visiblePx : m.windowPx - m.tabbarPx;
  const heightPx = Math.max(0, bottomPx - m.topPx);
  const storyMinPx = Math.ceil((keyboardUp ? m.visiblePx : m.windowPx) * STORY_SHARE);
  const alertsMinPx = Math.max(m.typingInAlerts ? ALERTS_MIN_NOTE_PX : ALERTS_MIN_PX, Math.ceil(m.needPx));
  return {
    keyboardUp,
    bottomPx,
    /** Covered at the bottom of the window; kept free below the page so its end can scroll clear. */
    coveredPx: m.windowPx - bottomPx,
    heightPx,
    storyMinPx,
    alertsMaxPx: Math.max(alertsMinPx, Math.floor(heightPx - storyMinPx - m.otherPx)),
  };
}

function tabbarHeightPx(): number {
  const tabbar = document.querySelector('.cf-tabbar');
  // Height is 0 while CSS hides it (`display: none`) on wide windows.
  return tabbar instanceof HTMLElement ? tabbar.getBoundingClientRect().height : 0;
}

/** Measured, not assumed: a long headline wraps, and more so in another language or text size. */
function neededPx(alerts: HTMLElement): number {
  const top = alerts.getBoundingClientRect().top - alerts.scrollTop;
  const bottoms = Array.from(alerts.querySelectorAll('[data-waiting]:not([hidden])'), (item) => {
    const need = item.querySelector('.cf-ai-table__need');
    return need ? need.getBoundingClientRect().bottom - top + NEED_MARGIN_PX : 0;
  });
  return Math.max(0, ...bottoms);
}

export function useAiTableLayout(
  refs: {
    page: RefObject<HTMLElement | null>;
    alerts: RefObject<HTMLElement | null>;
    story: RefObject<HTMLElement | null>;
  },
  active: boolean,
): void {
  const { page, alerts, story } = refs;
  useLayoutEffect(() => {
    const box = page.current;
    const alertsBox = alerts.current;
    const storyBox = story.current;
    if (!active || !box || !alertsBox || !storyBox) return;

    let frame = 0;
    let wasKeyboardUp = false;

    const publish = () => {
      frame = 0;
      const vv = window.visualViewport;
      // Pinch zoom also shrinks the visual viewport; that is not a keyboard.
      const visiblePx = vv && Math.abs(vv.scale - 1) < 0.01 ? vv.height : window.innerHeight;
      const rect = box.getBoundingClientRect();
      // Only a text field: after a navigation the page's own heading holds focus.
      const field = document.activeElement instanceof HTMLTextAreaElement ? document.activeElement : null;
      const typingInAlerts = alertsBox.contains(field);
      const layout = aiTableLayout({
        windowPx: window.innerHeight,
        visiblePx,
        topPx: rect.top + window.scrollY,
        tabbarPx: tabbarHeightPx(),
        otherPx: rect.height - alertsBox.getBoundingClientRect().height - storyBox.getBoundingClientRect().height,
        typingInAlerts,
        needPx: neededPx(alertsBox),
      });
      box.style.setProperty('--ai-table-height', `${layout.heightPx}px`);
      box.style.setProperty('--ai-table-story-min', `${layout.storyMinPx}px`);
      box.style.setProperty('--ai-table-alerts-max', `${layout.alertsMaxPx}px`);
      box.style.setProperty('--ai-table-covered', `${layout.coveredPx}px`);
      box.toggleAttribute('data-keyboard', layout.keyboardUp);

      // The keyboard can leave the message box below the fold on a very short phone: bring the
      // end of the page up to the keyboard, once, when it opens.
      if (layout.keyboardUp && !wasKeyboardUp && !typingInAlerts && field && box.contains(field)) {
        const after = box.getBoundingClientRect();
        window.scrollTo(0, Math.max(0, after.bottom + window.scrollY - layout.bottomPx));
      }
      wasKeyboardUp = layout.keyboardUp;
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(publish);
    };

    publish();

    // What sits above the page appears, grows and leaves on its own (safety banner, offline
    // notice, check requests), and moves this page without resizing it.
    const sizes = new ResizeObserver(schedule);
    const main = box.closest('main');
    const stacks = [main, main?.parentElement].filter((el): el is HTMLElement => el != null);
    const observeSizes = () => {
      sizes.disconnect();
      for (const el of [box, alertsBox, storyBox, ...stacks.flatMap((stack) => Array.from(stack.children))]) {
        sizes.observe(el);
      }
      schedule();
    };
    observeSizes();
    const presence = new MutationObserver(observeSizes);
    for (const stack of stacks) presence.observe(stack, { childList: true });
    // What waits can change while the strip keeps its height.
    const contents = new MutationObserver(schedule);
    contents.observe(alertsBox, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });

    const vv = window.visualViewport;
    window.addEventListener('resize', schedule);
    vv?.addEventListener('resize', schedule);
    box.addEventListener('focusin', schedule);
    box.addEventListener('focusout', schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      sizes.disconnect();
      presence.disconnect();
      contents.disconnect();
      window.removeEventListener('resize', schedule);
      vv?.removeEventListener('resize', schedule);
      box.removeEventListener('focusin', schedule);
      box.removeEventListener('focusout', schedule);
    };
  }, [page, alerts, story, active]);
}
