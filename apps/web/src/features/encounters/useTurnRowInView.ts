import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { EncounterWithCombatants } from '@campfire/schema';
import { scrollBehavior } from '../../lib/prefersReducedMotion';
import { fightPageScrolls } from './vtt/cockpitScroll';

/**
 * Brings the row of the combatant whose turn begins into view in the list. The page calls this
 * and hands each row its ref; dragging rows to a new place uses the same refs.
 */
export function useTurnRowInView({
  eid, encounter, currentCombatantId, panelTab, panelOpen,
}: {
  eid: number;
  encounter: EncounterWithCombatants | null;
  currentCombatantId: number | undefined;
  /** The tab on show, and whether the panel is open: the list can come back on screen by either. */
  panelTab: string;
  panelOpen: boolean;
}) {
  const combatantRowRefs = useRef(new Map<number, HTMLElement>());
  const setCombatantRowRef = useCallback((combatantId: number, el: HTMLElement | null) => {
    if (el) combatantRowRefs.current.set(combatantId, el);
    else combatantRowRefs.current.delete(combatantId);
  }, []);
  // Issue #1917 stage 1: `CombatantRow` is now `React.memo`-wrapped, so a per-row `rowRef`
  // callback recreated inline in the roster `.map()` below (`(el) => setCombatantRowRef(c.id,
  // el)`) would be a fresh function identity every render and defeat the memo for that prop
  // alone. `setCombatantRowRef` itself is already a stable (`[]` deps) top-level callback, so
  // a cached per-combatant-id binding can never become *wrong* — the thing it closes over
  // never changes identity.
  //
  // It can still make the cache *grow*. `RunSessionPage` is reused across encounters, so with
  // no reset every combatant id the session has ever shown would accumulate here for the life
  // of the page. Correct-forever and bounded are separate properties, and only the first
  // follows from the stable closure; the effect below clears both maps on `eid`, matching the
  // other per-encounter resets in this file.
  const combatantRowRefCallbacks = useRef(new Map<number, (el: HTMLElement | null) => void>());
  const getCombatantRowRef = useCallback(
    (combatantId: number) => {
      const cache = combatantRowRefCallbacks.current;
      let bound = cache.get(combatantId);
      if (!bound) {
        bound = (el: HTMLElement | null) => setCombatantRowRef(combatantId, el);
        cache.set(combatantId, bound);
      }
      return bound;
    },
    [setCombatantRowRef],
  );
  // Drop the previous encounter's cached ref bindings on switch, so the cache stays bounded
  // across a long session.
  //
  // ONLY the callback cache. Clearing `combatantRowRefs` here too is actively wrong (#2083
  // review): with the target encounter already in the React Query cache, `encounter` is
  // non-null in the same render `eid` changes, so rows mount and attach their refs during that
  // commit — and this passive effect, running afterwards, would drop refs for rows that are
  // still mounted. React does not re-invoke a ref until its identity changes, so those entries
  // would stay missing until the next render and the turn auto-scroll would silently fall back
  // to a `querySelector`. React already clears that map on unmount by invoking each ref with
  // null, so the belt-and-braces line was not harmless.
  useEffect(() => {
    combatantRowRefCallbacks.current.clear();
  }, [eid]);
  const autoScrollSkipped = useRef(false);
  // `RunSessionPage` is reused across encounters; reset the first-load latch so
  // each new encounter starts with the header controls visible.
  useEffect(() => {
    autoScrollSkipped.current = false;
  }, [eid]);
  useLayoutEffect(() => {
    if (encounter?.status !== 'running' || currentCombatantId == null) return;
    // The first time the current combatant resolves we are still at the top of the
    // encounter page; auto-scrolling now would hide the header controls on phones
    // and tablets. Only auto-scroll on subsequent turn changes.
    if (!autoScrollSkipped.current) {
      autoScrollSkipped.current = true;
      return;
    }
    const frame = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el =
          combatantRowRefs.current.get(currentCombatantId) ??
          document.querySelector<HTMLElement>(
            `[data-testid="combatant-row-${currentCombatantId}"][data-current-turn="true"]`,
          );
        if (!el) return;
        // The roster scrolls inside the cockpit's panel, and the page itself is locked —
        // a `window.scrollTo` computed against the viewport moves nothing, leaving the new
        // actor off-screen. Ask the row to bring itself into view instead, which scrolls
        // whichever ancestor actually scrolls, and judge "already visible" against that
        // container rather than the window.
        const scroller = el.closest<HTMLElement>('.cf-vtt-panel-body');
        const rect = el.getBoundingClientRect();
        const bounds = scroller?.getBoundingClientRect();
        const top = bounds?.top ?? 0;
        const bottom = bounds?.bottom ?? window.innerHeight;
        if (rect.bottom > top && rect.top < bottom) return;
        if (scroller && fightPageScrolls()) {
          // Move the roster only. A DM looking at the map should not be pulled away from it.
          scroller.scrollBy({ top: (rect.top + rect.bottom - top - bottom) / 2, behavior: scrollBehavior() });
          return;
        }
        el.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
      });
    });
    return () => cancelAnimationFrame(frame);
    // `panelTab`/`panelOpen` are dependencies because a turn can advance while the roster
    // is hidden — another tab, or the panel collapsed. `scrollIntoView` does nothing
    // through a `display: none` ancestor, so without re-running when the roster comes
    // back the new actor stays off-screen in a long list. The in-view check below makes
    // the extra runs free when it is already visible.
  }, [encounter?.status, currentCombatantId, panelTab, panelOpen]);
  return { combatantRowRefs, getCombatantRowRef };
}
