import { useEffect, useRef, type RefObject } from 'react';
import { useLocation } from 'react-router-dom';
import {
  fallbackPageTitle,
  focusMainDestination,
  formatDocumentTitle,
  pageTitleFromMain,
  shouldMoveFocusOnNavigation,
} from './routeFocus';

type Props = {
  mainRef: RefObject<HTMLElement | null>;
  campaignName?: string | null;
};

/**
 * Playwright / automation bridge for `focusMainDestination`'s recovery-window
 * override (issue #591 / PR #1957 review). Namespaced under the same
 * `__CAMPFIRE_E2E__` symbol Announcer.tsx uses (issue #434) and attached only
 * under the same `navigator.webdriver` gate — never read in normal production
 * browsing. `route-focus-slow-heading.spec.ts` seeds `routeFocusGraceMs` via
 * `page.addInitScript` before navigating so it can exercise the recovery-window
 * boundary in milliseconds instead of waiting out the real multi-second budget.
 */
type CampfireE2EWindow = Window & {
  __CAMPFIRE_E2E__?: { routeFocusGraceMs?: number } | true;
};

function readRouteFocusGraceMsOverride(): number | undefined {
  const w = window as CampfireE2EWindow;
  if (!w.navigator?.webdriver) return undefined;
  const hooks = w.__CAMPFIRE_E2E__;
  if (typeof hooks !== 'object' || hooks == null) return undefined;
  return typeof hooks.routeFocusGraceMs === 'number' ? hooks.routeFocusGraceMs : undefined;
}

/**
 * Moves keyboard focus to the new page's h1 (or main) on pathname changes and
 * keeps document.title in sync. Query/hash-only updates are left to the page
 * (tabs, filters, EntityDeepLinkFocus, dialogs).
 */
export function RouteChangeFocus({ mainRef, campaignName = null }: Props) {
  const location = useLocation();
  const previousPathnameRef = useRef<string | null>(null);
  const campaignRef = useRef(campaignName);
  campaignRef.current = campaignName;
  /** The address whose page is on screen. While the next page loads, the browser is already ahead. */
  const shownAddressRef = useRef<string | null>(null);
  /** What had the focus at the first key or click while the page at `address` was loading. */
  const leftAtRef = useRef<{ address: string; focused: Element | null } | null>(null);

  // Keys and clicks only, not every focus change: a dialog that closes with a navigation gives the
  // focus back to its button, and that is not the person moving on.
  useEffect(() => {
    const remember = () => {
      const address = window.location.pathname;
      if (address === shownAddressRef.current) leftAtRef.current = null;
      else if (leftAtRef.current?.address !== address) {
        leftAtRef.current = { address, focused: document.activeElement };
      }
    };
    document.addEventListener('keydown', remember, true);
    document.addEventListener('pointerdown', remember, true);
    return () => {
      document.removeEventListener('keydown', remember, true);
      document.removeEventListener('pointerdown', remember, true);
    };
  }, []);

  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;

    const previousPathname = previousPathnameRef.current;
    previousPathnameRef.current = location.pathname;
    const address = window.location.pathname;
    const leftAt = leftAtRef.current?.address === address ? leftAtRef.current.focused : null;
    shownAddressRef.current = address;
    leftAtRef.current = null;

    // Pathname unchanged (query/hash-only) — leave title/focus to the page.
    if (previousPathname === location.pathname) return;

    const pathFallback = fallbackPageTitle(location.pathname);
    const onPageTitle = (pageTitle: string) => {
      document.title = formatDocumentTitle({
        page: pageTitle,
        campaignName: campaignRef.current,
      });
    };

    // Entity deep-links: EntityDeepLinkFocus owns keyboard focus, but we still
    // observe async h1 text so document.title does not stick on the path fallback.
    return focusMainDestination(main, {
      fallbackPageTitle: pathFallback,
      onPageTitle,
      moveFocus: shouldMoveFocusOnNavigation(
        previousPathname,
        location.pathname,
        location.hash,
      ),
      // This runs after the first page is on screen, so its buttons may already have been used.
      focusedBefore: previousPathname === null ? document.body : (leftAt ?? document.activeElement),
      graceMs: readRouteFocusGraceMsOverride(),
    });
  }, [location.pathname, location.hash, mainRef]);

  // Campaign names resolve asynchronously from context; refresh the title once
  // the name is known without stealing focus from the page we just landed on.
  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    const page =
      pageTitleFromMain(main) ?? fallbackPageTitle(location.pathname);
    document.title = formatDocumentTitle({
      page,
      campaignName: campaignRef.current,
    });
  }, [campaignName, location.pathname, mainRef]);

  return null;
}
