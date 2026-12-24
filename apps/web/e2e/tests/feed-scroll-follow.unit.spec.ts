import { expect, test } from '@playwright/test';
import {
  FEED_NEAR_BOTTOM_PX,
  followLatestAfterUserScroll,
  isFeedNearBottom,
  readerScrolledUp,
  shouldScrollTranscriptToTailOnMount,
  unreadAfterFeedGrowth,
} from '../../src/features/ai-dm/feedScrollFollow';

test.describe('transcript feed scroll follow (#590)', () => {
  test('near-bottom threshold matches documented px budget', () => {
    expect(FEED_NEAR_BOTTOM_PX).toBeGreaterThan(0);
  });

  test('detects when the reader is pinned to the tail', () => {
    expect(isFeedNearBottom(952, 1000, 48, 48)).toBe(true);
    expect(isFeedNearBottom(800, 1000, 48, 48)).toBe(false);
  });

  test('increments unread only when not following and entries grow', () => {
    expect(unreadAfterFeedGrowth(0, true, 10, 12)).toBe(0);
    expect(unreadAfterFeedGrowth(2, false, 10, 12)).toBe(4);
    expect(unreadAfterFeedGrowth(2, false, 10, 10)).toBe(2);
  });

  test('user scroll at the tail re-enables follow mode', () => {
    expect(followLatestAfterUserScroll(true)).toBe(true);
    expect(followLatestAfterUserScroll(false)).toBe(false);
  });

  test('a move up is the reader\'s unless the feed got shorter', () => {
    expect(readerScrolledUp({ top: 900, max: 900 }, { top: 860, max: 900 })).toBe(true);
    expect(readerScrolledUp({ top: 900, max: 900 }, { top: 860, max: 940 })).toBe(true);
    // The browser moves a feed that lost height to its new end.
    expect(readerScrolledUp({ top: 900, max: 900 }, { top: 860, max: 860 })).toBe(false);
    // The page scrolling to the end.
    expect(readerScrolledUp({ top: 900, max: 900 }, { top: 940, max: 940 })).toBe(false);
  });

  test('hydrated transcript at scrollTop 0 should pin to tail on mount', () => {
    expect(shouldScrollTranscriptToTailOnMount(0, 0, 100, 48)).toBe(false);
    expect(shouldScrollTranscriptToTailOnMount(40, 0, 2000, 400)).toBe(true);
    expect(shouldScrollTranscriptToTailOnMount(40, 1600, 2000, 400)).toBe(false);
  });
});
