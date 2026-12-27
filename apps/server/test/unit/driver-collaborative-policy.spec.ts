import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import { DRIVER_LIVE_PLAY_TOOL_NAMES } from '../../src/modules/ai-driver/ai-driver.service';
import {
  DRIVER_CO_DM_SAFE_TOOLS,
  DRIVER_COLLABORATIVE_CONFIRM_ATTEMPTS_PER_TURN,
  DRIVER_CONFIRM_TOOL_ATTEMPTS_PER_TURN,
  checkDriverPolicyRateLimits,
  resolveDriverToolPolicy,
  type DriverSessionProfile,
} from '../../src/modules/ai-driver/driver-tool-policy';

/**
 * Issue #1051 — collaborative handoff, at the policy seam.
 *
 * `resolveDriverToolPolicy` is a pure function, so the rule "nothing changes the game without a
 * person" is provable here rather than inferred from an end-to-end run.
 */
describe('collaborative handoff tool policy (#1051)', () => {
  const livePlay = (name: string) => ({
    profile: 'live' as DriverSessionProfile,
    tool: { name, mutating: true, proposalCapable: false },
    onLivePlayAllowList: true,
  });

  const PROFILES: DriverSessionProfile[] = ['prep', 'live', 'aftermath', 'downtime'];
  /** Changes nobody may add to by accident: this is the whole list of what runs without approval. */
  const SAFE = ['generate_ai_map', 'refine_ai_map', 'roll_action_dice', 'roll_check', 'roll_creature_check', 'roll_dice', 'saving_throw'];

  it.each(PROFILES)('lets only the short safe list run by itself (%s)', (profile) => {
    expect([...DRIVER_CO_DM_SAFE_TOOLS].sort()).toEqual(SAFE);
    for (const name of DRIVER_LIVE_PLAY_TOOL_NAMES) {
      const ctx = { ...livePlay(name), profile };
      const coDm = resolveDriverToolPolicy({ ...ctx, collaborative: true });
      const noFight = (name === 'end_encounter' && profile !== 'live') || (name === 'remove_combatant' && (profile === 'aftermath' || profile === 'downtime'));
      const expected = SAFE.includes(name) ? 'auto' : noFight ? 'deny' : 'confirm';
      expect({ name, policy: coDm.policy, offer: coDm.offer }).toEqual({ name, policy: expected, offer: expected !== 'deny' });
    }
  });

  it.each(PROFILES)('makes a tool nobody listed wait (%s)', (profile) => {
    const ctx = { ...livePlay('some_future_tool'), profile };
    expect(resolveDriverToolPolicy({ ...ctx, collaborative: true })).toMatchObject({ policy: 'confirm', offer: true });
  });

  it('keeps reads automatic', () => {
    const tool = { name: 'get_party', mutating: false, proposalCapable: false };
    expect(resolveDriverToolPolicy({ profile: 'live', tool, onLivePlayAllowList: false, collaborative: true }).policy).toBe('auto');
  });

  it('names every change that can wait, in English and in Arabic', () => {
    const names = (lng: string): Record<string, string> =>
      JSON.parse(readFileSync(join(__dirname, `../../../web/src/i18n/locales/${lng}/table.json`), 'utf8')).table.confirmations
        .action;
    const en = names('en');
    const ar = names('ar');
    // add_session_recap has a proposal path, so it never waits here. Objectives have none, and wait
    // while the AI runs the game alone.
    const waiting = [
      ...DRIVER_LIVE_PLAY_TOOL_NAMES.filter((name) => !SAFE.includes(name) && name !== 'add_session_recap'),
      'add_objective',
      'update_objective',
    ];
    expect(Object.keys(en).sort()).toEqual([...waiting].sort());
    for (const name of waiting) {
      expect(en[name]).toMatch(/^[A-Z][^_]+$/);
      expect(ar[name]).toMatch(/[\u0600-\u06FF]/);
    }
  });

  it('refuses what is on no list, proposes what can be proposed, and never deletes', () => {
    const denied = {
      profile: 'live' as DriverSessionProfile,
      tool: { name: 'update_npc', mutating: true, proposalCapable: false },
      onLivePlayAllowList: false,
    };
    expect(resolveDriverToolPolicy({ ...denied, collaborative: true }).policy).toBe('deny');

    const canon = {
      profile: 'live' as DriverSessionProfile,
      tool: { name: 'create_npc', mutating: true, proposalCapable: true },
      onLivePlayAllowList: false,
    };
    expect(resolveDriverToolPolicy({ ...canon, collaborative: true }).policy).toBe('propose');

    const forbidden = {
      profile: 'live' as DriverSessionProfile,
      tool: { name: 'delete_npc', mutating: true, proposalCapable: false },
      onLivePlayAllowList: true,
    };
    expect(resolveDriverToolPolicy({ ...forbidden, collaborative: true }).policy).toBe('deny');

    // And an aftermath `deny` stays denied.
    const aftermathRemove = {
      profile: 'aftermath' as DriverSessionProfile,
      tool: { name: 'remove_combatant', mutating: true, proposalCapable: false },
      onLivePlayAllowList: true,
    };
    expect(resolveDriverToolPolicy({ ...aftermathRemove, collaborative: true }).policy).toBe('deny');
  });

  it('changes nothing at all when the mode is off', () => {
    for (const name of DRIVER_LIVE_PLAY_TOOL_NAMES) {
      const off = resolveDriverToolPolicy(livePlay(name));
      const undefinedFlag = resolveDriverToolPolicy({ ...livePlay(name), collaborative: undefined });
      expect(undefinedFlag).toEqual(off);
    }
  });

  it('raises the per-turn confirm budget so the mode cannot trip its own rate limit', () => {
    // One ordinary combat turn is easily four confirmations (resolve, apply, condition, next
    // turn). At the solo cap of three, the mode would surface tool errors, feed the stuck
    // ladder, and march toward the emergency pause — breaking itself the moment it is used.
    expect(DRIVER_COLLABORATIVE_CONFIRM_ATTEMPTS_PER_TURN).toBeGreaterThan(DRIVER_CONFIRM_TOOL_ATTEMPTS_PER_TURN);

    const session = { confirmToolAttemptsThisTurn: DRIVER_CONFIRM_TOOL_ATTEMPTS_PER_TURN, policyViolationsThisTurn: 0 };
    expect(checkDriverPolicyRateLimits(session, { call: 'asks' }).ok).toBe(false);
    expect(checkDriverPolicyRateLimits(session, { collaborative: true, call: 'asks' }).ok).toBe(true);
  });

  it('does NOT raise the policy-violation ceiling that triggers the emergency pause', () => {
    // A model attempting denied tools is misbehaving in every mode. Collaborative handoff is a
    // statement about who decides mechanics, not a relaxation of what the seat may attempt.
    const session = { confirmToolAttemptsThisTurn: 0, policyViolationsThisTurn: 5 };
    const collab = checkDriverPolicyRateLimits(session, { collaborative: true, call: 'other' });
    expect(collab.ok).toBe(false);
    if (!collab.ok) expect(collab.emergencyPause).toBe(true);
  });
});
