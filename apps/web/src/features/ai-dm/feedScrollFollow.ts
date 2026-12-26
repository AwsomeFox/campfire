/**
 * Transcript / feed scroll follow helpers (issue #590).
 *
 * Playwright unit specs pin follow-vs-read-history behaviour without a browser (mirrors
 * combatLogAccessibility / narrationAccessibility); only the reading place needs the page.
 */

export const FEED_NEAR_BOTTOM_PX = 48;

export function isFeedNearBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  threshold = FEED_NEAR_BOTTOM_PX,
): boolean {
  if (scrollHeight <= clientHeight) return true;
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

/** Unread count after the feed grows while the reader is not pinned to the tail. */
export function unreadAfterFeedGrowth(
  unread: number,
  followLatest: boolean,
  previousEntryCount: number,
  nextEntryCount: number,
): number {
  const delta = Math.max(0, nextEntryCount - previousEntryCount);
  if (delta === 0) return unread;
  if (followLatest) return 0;
  return unread + delta;
}

/** Whether a user scroll gesture should pin follow mode to the tail. */
export function followLatestAfterUserScroll(nearBottom: boolean): boolean {
  return nearBottom;
}

/** Heights are rounded and positions are not, so on many phone screens the end is not quite `max`. */
const ROUNDING_PX = 2;

/** Clearly on the way down, not a finger trembling on the way up. */
const HEADING_DOWN_PX = 8;

export type FeedFollow = {
  follows: boolean;
  /** While following, where the feed was left; while reading back, the furthest up since then. */
  mark: number;
};

/**
 * Whether the feed goes on following after it moved or grew, from positions alone.
 *
 * While it follows, only the reader moves it up: the page scrolls to the end, and the browser
 * moves it only to an end that came up. Once they have, it stays theirs, however close the end,
 * until they come back down to it.
 *
 * A feed that got `taller` (the keyboard closed) had its end that much higher for a moment, which
 * `max` no longer says when text has come in since.
 */
export function followAfterScroll(before: FeedFollow, now: { top: number; max: number; taller?: number }): FeedFollow {
  if (before.follows) {
    const mark = Math.max(now.top, Math.min(before.mark - (now.taller ?? 0), now.max));
    return now.top < mark - ROUNDING_PX ? { follows: false, mark: now.top } : { follows: true, mark };
  }
  const down = now.top - before.mark;
  const back = down > 0 && now.max - now.top <= (down > HEADING_DOWN_PX ? FEED_NEAR_BOTTOM_PX : ROUNDING_PX);
  return back ? { follows: true, mark: now.top } : { follows: false, mark: Math.min(before.mark, now.top) };
}

/** Hydrated transcripts start at scrollTop 0; pin to the tail on first layout when entries exist. */
export function shouldScrollTranscriptToTailOnMount(
  entryCount: number,
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): boolean {
  if (entryCount === 0) return false;
  return !isFeedNearBottom(scrollTop, scrollHeight, clientHeight);
}

/** The entry at the top of the window, and how much of it is above. */
export type ReadingPlace = { entry: Element; above: number };

export function readingPlace(feed: Element, content: Element | null): ReadingPlace | null {
  const top = feed.getBoundingClientRect().top;
  for (const entry of Array.from(content?.children ?? [])) {
    const box = entry.getBoundingClientRect();
    if (box.bottom > top) return { entry, above: (top - box.top) / box.height };
  }
  return null;
}

/** Put the same words at the top again after the lines have been broken anew. */
export function returnToPlace(feed: Element, { entry, above }: ReadingPlace): void {
  const box = entry.getBoundingClientRect();
  if (entry.isConnected) feed.scrollTop += box.top + above * box.height - feed.getBoundingClientRect().top;
}
