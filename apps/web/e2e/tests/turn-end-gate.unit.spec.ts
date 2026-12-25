/**
 * End-turn gate priority (issue #1933) — pins which reason wins when a safety hold, the
 * sync gate, and the `dmControlsTurns` setting are true at once, without a browser.
 */
import { expect, test } from '@playwright/test';
import { turnEndGateReason, turnEndStandingReason } from '../../src/features/encounters/turnEndGate';

const BASE = {
  canEndTurn: true,
  isYourTurn: true,
  dmControlsTurns: false,
  safetyHoldActive: false,
  syncBlocked: false,
};

test.describe('turnEndGateReason (issue #1933)', () => {
  test('nothing blocking: no reason', () => {
    expect(turnEndGateReason(BASE)).toBeNull();
  });

  test('a safety hold wins over everything else, even when canEndTurn is false too', () => {
    expect(turnEndGateReason({ ...BASE, safetyHoldActive: true })).toBe('safetyHold');
    expect(
      turnEndGateReason({
        ...BASE,
        canEndTurn: false,
        dmControlsTurns: true,
        safetyHoldActive: true,
        syncBlocked: true,
      }),
    ).toBe('safetyHold');
  });

  test('canEndTurn true but the sync gate is blocking: syncBlocked', () => {
    expect(turnEndGateReason({ ...BASE, syncBlocked: true })).toBe('syncBlocked');
  });

  test('a player on their own turn but the DM controls turns: dmControlsTurns', () => {
    expect(
      turnEndGateReason({ ...BASE, canEndTurn: false, isYourTurn: true, dmControlsTurns: true }),
    ).toBe('dmControlsTurns');
  });

  test('a plain onlooker (not the DM, not this turn\'s owner): no reason — applicability wins over dmControlsTurns', () => {
    // TurnWorkspace renders for every viewer of a running encounter, not only the DM/owner
    // (only its action-economy detail section is owner/DM-gated) — a true onlooker reaches
    // this resolver with both canEndTurn and isYourTurn false.
    expect(
      turnEndGateReason({ ...BASE, canEndTurn: false, isYourTurn: false, dmControlsTurns: false }),
    ).toBeNull();
  });

  test('a plain onlooker during a safety hold STILL gets no reason — applicability must be decided before the hold, or a disabled End-turn button flickers into existence for viewers who never had one', () => {
    expect(
      turnEndGateReason({
        ...BASE,
        canEndTurn: false,
        isYourTurn: false,
        dmControlsTurns: false,
        safetyHoldActive: true,
      }),
    ).toBeNull();
  });

  test('syncBlocked is ignored once canEndTurn is already false for a different reason', () => {
    // dmControlsTurns wins; syncBlocked does not also apply once the button is
    // fundamentally not the player's to press right now.
    expect(
      turnEndGateReason({ ...BASE, canEndTurn: false, dmControlsTurns: true, syncBlocked: true }),
    ).toBe('dmControlsTurns');
  });
});

/**
 * `dmControlsTurns` is a campaign SETTING, not a passing condition, so it gets a
 * permanently visible line rather than a hover-only tooltip — the same distinction the
 * Start button draws between its roster hints and the transient gates (issue #1933 review).
 * Adopting GatedControl had replaced that line with a bubble, leaving a sighted mouse user
 * with a dead control and no explanation.
 */
test.describe('turnEndStandingReason (issue #1933) — standing, not transient', () => {
  test('a player whose DM controls turns gets the standing reason', () => {
    expect(turnEndStandingReason({ canEndTurn: false, isYourTurn: true, dmControlsTurns: true })).toBe('dmControlsTurns');
  });
  test('it is unaffected by the transient gates that outrank it in the tooltip', () => {
    const standing = { canEndTurn: false, isYourTurn: true, dmControlsTurns: true };
    expect(turnEndGateReason({ ...standing, safetyHoldActive: true, syncBlocked: true })).toBe('safetyHold');
    expect(turnEndStandingReason(standing)).toBe('dmControlsTurns');
  });
  test('a plain onlooker still gets nothing — applicability wins', () => {
    expect(turnEndStandingReason({ canEndTurn: false, isYourTurn: false, dmControlsTurns: true })).toBeNull();
  });
  test('a viewer who CAN end the turn has no standing reason', () => {
    expect(turnEndStandingReason({ canEndTurn: true, isYourTurn: true, dmControlsTurns: true })).toBeNull();
  });
});
