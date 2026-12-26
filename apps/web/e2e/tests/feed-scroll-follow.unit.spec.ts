import { expect, test } from '@playwright/test';
import {
  FEED_NEAR_BOTTOM_PX,
  followAfterScroll,
  followLatestAfterUserScroll,
  isFeedNearBottom,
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

  const following = { follows: true, mark: 900 };

  test('a move up is the reader\'s unless the feed got shorter', () => {
    expect(followAfterScroll(following, { top: 860, max: 900 })).toEqual({ follows: false, mark: 860 });
    expect(followAfterScroll(following, { top: 860, max: 940 }).follows).toBe(false);
    // The browser moves a feed that lost height to its new end.
    expect(followAfterScroll(following, { top: 860, max: 860 })).toEqual({ follows: true, mark: 860 });
    // The feed grew, or the page scrolled to the end.
    expect(followAfterScroll(following, { top: 900, max: 960 }).follows).toBe(true);
    expect(followAfterScroll(following, { top: 940, max: 940 })).toEqual({ follows: true, mark: 940 });
  });

  test('a feed that got taller and grew at once has not been moved by the reader', () => {
    // The keyboard gave back 200 px, the browser moved the feed to 700, then text came in.
    expect(followAfterScroll(following, { top: 700, max: 1000, end: 700 })).toEqual({ follows: true, mark: 700 });
    expect(followAfterScroll(following, { top: 690, max: 1000, end: 700 }).follows).toBe(false);
    // It had grown under a finger before, so the end was still below and nothing but the finger moved it.
    expect(followAfterScroll(following, { top: 880, max: 1000, end: 950 }).follows).toBe(false);
  });

  test('rounding is not a move, but small steps add up', () => {
    // Where a screen with a scale of 2.625 stops when the keyboard closes; the height says 900.
    let feed = followAfterScroll({ follows: true, mark: 1200 }, { top: 899.33, max: 900 });
    expect(feed.follows).toBe(true);
    // New text moves the end away, and nobody has moved the story.
    feed = followAfterScroll(feed, { top: 899.33, max: 924 });
    expect(feed.follows).toBe(true);
    for (const top of [899, 898]) feed = followAfterScroll(feed, { top, max: 924 });
    expect(feed.follows).toBe(true);
    expect(followAfterScroll(feed, { top: 897, max: 924 }).follows).toBe(false);
  });

  test('a reader close to the end keeps their place until they come back down', () => {
    let feed = { follows: false, mark: 900 };
    // One arrow press: a smooth scroll that ends in steps of a pixel, while text comes in.
    for (const top of [899, 890, 868, 861, 860]) feed = followAfterScroll(feed, { top, max: 900 });
    expect(feed).toEqual({ follows: false, mark: 860 });
    // A trembling finger is not a return.
    expect(followAfterScroll(feed, { top: 863, max: 900 }).follows).toBe(false);
    // Text moves the end away while they scroll down to it.
    expect(followAfterScroll(feed, { top: 900, max: 924 }).follows).toBe(true);
    // All the way down counts however short the way was.
    expect(followAfterScroll({ follows: false, mark: 896 }, { top: 900, max: 900 }).follows).toBe(true);
    expect(followAfterScroll({ follows: false, mark: 200 }, { top: 500, max: 900 }).follows).toBe(false);
  });

  test('the end coming up to someone reading back is not their return', () => {
    expect(followAfterScroll({ follows: false, mark: 860 }, { top: 700, max: 700 }).follows).toBe(false);
  });

  test('hydrated transcript at scrollTop 0 should pin to tail on mount', () => {
    expect(shouldScrollTranscriptToTailOnMount(0, 0, 100, 48)).toBe(false);
    expect(shouldScrollTranscriptToTailOnMount(40, 0, 2000, 400)).toBe(true);
    expect(shouldScrollTranscriptToTailOnMount(40, 1600, 2000, 400)).toBe(false);
  });
});
