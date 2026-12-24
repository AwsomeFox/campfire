/**
 * Transcript / feed scroll follow helpers (issue #590).
 *
 * Pure functions only — Playwright unit specs pin follow-vs-read-history behaviour
 * without a browser (mirrors combatLogAccessibility / narrationAccessibility).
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

/** More than rounding: the reader moved the feed. */
const READER_MOVED_PX = 2;
/** Clearly on the way down, not a finger trembling on the way up. */
const HEADING_DOWN_PX = 8;

export type FeedFollow = {
  follows: boolean;
  /** While following, where the feed was left; while reading back, the furthest up since then. */
  mark: number;
};

/**
 * Whether the feed goes on following after a scroll, from positions alone.
 *
 * While it follows, only the reader moves it up: the page scrolls to the end, and the browser
 * moves it only when its end moves up. Once they have, it stays theirs, however small the steps
 * and however close the end, until they come back down to the end or the end comes to them.
 */
export function followAfterScroll(before: FeedFollow, now: { top: number; max: number }): FeedFollow {
  if (before.follows) {
    const left = Math.min(before.mark, now.max);
    if (now.top < left - READER_MOVED_PX) return { follows: false, mark: now.top };
    // Small steps add up instead of each being too small to count.
    return { follows: true, mark: Math.max(left, now.top) };
  }
  const down = now.top - before.mark;
  const toEnd = now.max - now.top;
  const back = down > 0 && toEnd <= (down > HEADING_DOWN_PX ? FEED_NEAR_BOTTOM_PX : READER_MOVED_PX);
  const endCameUp = now.max < before.mark - 1;
  return back || endCameUp
    ? { follows: true, mark: now.top }
    : { follows: false, mark: Math.min(before.mark, now.top) };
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
