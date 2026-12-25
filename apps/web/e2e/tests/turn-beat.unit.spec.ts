/**
 * The rules for announcing a turn (issue #1906). What the page and the notice do with them is in
 * test/component: RunSessionPage.liveFight.spec.tsx and TurnChangeBeat.spec.tsx.
 */
import { expect, test } from '@playwright/test';
import { formatDocumentTitle, setDocumentTitlePrefix } from '../../src/app/routeFocus';
import { isCampaignEvent } from '../../src/lib/useCampaignEvents';
import { detectSseTurnBeat, detectTurnBeat, isStaleTurnBeatFrame, previousTurnBeatForFrame, shouldConsumeTurnBeatResync, shouldReconcileTurnBeatRead, turnBeatKey, type PendingPolledTurnBeat, type TurnBeatSnapshot } from '../../src/features/encounters/turnBeat';

const initial: TurnBeatSnapshot = {
  encounterId: 8,
  combatantId: 12,
  round: 1,
  turnVersion: 4,
  isYourTurn: false,
};

test.describe('turn-change beat (issue #1906)', () => {
  test('uses an initial snapshot as a silent baseline and does not replay refetches', () => {
    expect(detectTurnBeat(null, initial)).toBeNull();
    expect(detectTurnBeat(initial, initial)).toBeNull();
    expect(turnBeatKey(initial)).toBe('8:12:1');
  });

  test('preserves an SSE edge that precedes the initial encounter baseline', () => {
    expect(detectSseTurnBeat(null, initial)).toBe('turn');
    expect(detectSseTurnBeat(initial, initial)).toBeNull();
  });

  test('consumes a resync only after a newer successful encounter query function completes', () => {
    expect(shouldConsumeTurnBeatResync(null, 20)).toBe(false);
    expect(shouldConsumeTurnBeatResync(20, 20)).toBe(false);
    expect(shouldConsumeTurnBeatResync(20, 21)).toBe(true);
  });

  test('lets a newer-turn poll repair one missed frame without regressing an SSE baseline', () => {
    expect(shouldReconcileTurnBeatRead(null, 21, 4, 5)).toBe(true);
    expect(shouldReconcileTurnBeatRead(null, 22, 5, 5)).toBe(false);
    expect(shouldReconcileTurnBeatRead(null, 23, 5, 4)).toBe(false);
    expect(shouldReconcileTurnBeatRead(20, 21, 4, 4)).toBe(true);
  });

  test('rejects only stream frames older than the current server turn revision', () => {
    expect(isStaleTurnBeatFrame(5, 4)).toBe(true);
    expect(isStaleTurnBeatFrame(5, 5)).toBe(false);
    expect(isStaleTurnBeatFrame(5, 6)).toBe(false);
    expect(isStaleTurnBeatFrame(5, undefined)).toBe(false);
    expect(isStaleTurnBeatFrame(null, 4)).toBe(false);
  });

  test('preserves the edge when a poll wins the race with its equal-version frame', () => {
    const polled = { ...initial, combatantId: 13, turnVersion: 5 };
    const pendingPoll: PendingPolledTurnBeat = { turnVersion: 5, previous: initial };

    expect(detectSseTurnBeat(previousTurnBeatForFrame(polled, pendingPoll, 5), polled)).toBe('turn');
    expect(previousTurnBeatForFrame(polled, pendingPoll, 4)).toBe(polled);
    expect(previousTurnBeatForFrame(polled, pendingPoll, 6)).toBe(polled);
  });

  test('emits an undo edge after a silent refetch baseline advances past a missed frame', () => {
    const missed = { ...initial, combatantId: 13 };
    expect(detectTurnBeat(initial, missed)).toBe('turn');
    expect(detectSseTurnBeat(missed, initial)).toBe('turn');
  });

  test('a turn that nobody can be named for is still an edge', () => {
    expect(detectSseTurnBeat(initial, { ...initial, combatantId: null })).toBe('turn');
  });

  test('a resync that is no longer armed takes no read, however new', () => {
    expect(shouldConsumeTurnBeatResync(null, Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  test('detects an owned edge once per combatant and round', () => {
    const yours = { ...initial, combatantId: 15, isYourTurn: true };
    expect(detectTurnBeat(initial, yours)).toBe('your-turn');
    expect(detectTurnBeat(yours, yours)).toBeNull();
    expect(detectTurnBeat(yours, { ...yours, round: 2 })).toBe('your-turn');
  });

  test('renders an active-removal successor frame as a fresh owned turn', () => {
    const successor = { ...initial, combatantId: 15, isYourTurn: true };
    expect(detectSseTurnBeat(initial, successor)).toBe('your-turn');
  });

  test('classifies ordinary changes and round wraps for the viewer-safe ticker', () => {
    expect(detectTurnBeat(initial, { ...initial, combatantId: 13 })).toBe('turn');
    expect(detectTurnBeat(initial, { ...initial, combatantId: 13, round: 2 })).toBe('round-wrap');
    expect(detectTurnBeat(initial, { ...initial, combatantId: null, round: 2 })).toBe('round-wrap');
    expect(detectTurnBeat({ ...initial, combatantId: null }, { ...initial, combatantId: null, round: 2 })).toBe('round-wrap');
  });

  test('accepts the optional turn_changed frame fields and rejects malformed values', () => {
    expect(isCampaignEvent({
      type: 'encounter.turn_changed', campaignId: 2, encounterId: 8, at: '2026-08-05T00:00:00.000Z',
      round: 2, turnVersion: 9, currentCombatantId: 15, combatantKind: 'character',
    })).toBe(true);
    expect(isCampaignEvent({
      type: 'encounter.turn_changed', campaignId: 2, encounterId: 8, at: '2026-08-05T00:00:00.000Z',
      round: 2, currentCombatantId: 15, combatantKind: 'monster', turnReverted: true,
    })).toBe(true);
    expect(isCampaignEvent({
      type: 'encounter.turn_changed', campaignId: 2, encounterId: 8, at: '2026-08-05T00:00:00.000Z',
      round: -1,
    })).toBe(false);
    expect(isCampaignEvent({
      type: 'encounter.turn_changed', campaignId: 2, encounterId: 8, at: '2026-08-05T00:00:00.000Z',
      turnReverted: false,
    })).toBe(false);
    expect(isCampaignEvent({
      type: 'encounter.turn_changed', campaignId: 2, encounterId: 8, at: '2026-08-05T00:00:00.000Z',
      turnVersion: -1,
    })).toBe(false);
  });

  test('title prefix is retained when RouteChangeFocus formats a replacement title', () => {
    setDocumentTitlePrefix('● Your turn — ');
    expect(formatDocumentTitle({ page: 'Encounters', campaignName: 'Cinderhaven' }))
      .toBe('● Your turn — Encounters · Cinderhaven · Campfire');
    setDocumentTitlePrefix(null);
    expect(formatDocumentTitle({ page: 'Encounters', campaignName: 'Cinderhaven' }))
      .toBe('Encounters · Cinderhaven · Campfire');
  });
});
