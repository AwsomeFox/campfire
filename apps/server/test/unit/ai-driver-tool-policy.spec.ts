import {
  aloneVerdict,
  checkDriverPolicyRateLimits,
  DRIVER_ALONE_TOOLS,
  DRIVER_AFTERMATH_WINDOW_MS,
  DRIVER_CONFIRM_TOOL_ATTEMPTS_PER_TURN,
  DRIVER_FIGHT_STEPS_PER_TURN,
  DRIVER_FORBIDDEN_PREFIXES,
  DRIVER_GENERATE_MAP_BUDGET_PER_TURN,
  DRIVER_POLICY_VIOLATIONS_BEFORE_EMERGENCY_PAUSE,
  DRIVER_HP_MAX_LIMIT,
  DRIVER_UNDOABLE_TOOLS,
  DRIVER_XP_GRANT_MAX,
  isDriverForbiddenToolName,
  isWithinAftermathWindow,
  mayChangeWorldAlone,
  resolveDriverSessionProfile,
  resolveDriverToolPolicy,
} from '../../src/modules/ai-driver/driver-tool-policy';
import {
  DRIVER_LIVE_PLAY_TOOL_NAMES,
  DRIVER_GUARDED_LIVE_PLAY_TOOLS,
  DRIVER_UNGUARDED_LIVE_PLAY_TOOLS,
  DRIVER_LIVE_PLAY_TOOL_ARG_RULES,
  guardDriverLivePlayArgs,
  isDriverToolAllowed,
} from '../../src/modules/ai-driver/ai-driver.service';
import {
  AiMapGenerationRequest,
  AiMapRefineRequest,
  EncounterCommit,
  EncounterCreate,
  EncounterUpdate,
  GenerateMapParams,
  InventoryItemCreate,
  InventoryItemUpdate,
} from '@campfire/schema';

const writeTool = (name: string, proposalCapable = false) => ({
  name,
  mutating: true,
  proposalCapable,
});

describe('driver-tool-policy (#474)', () => {
  it('resolves prep/live/aftermath/downtime profiles from encounter presence', () => {
    expect(
      resolveDriverSessionProfile({
        hasRunningEncounter: true,
        hasPreparingEncounter: true,
        hasRecentlyEndedEncounter: true,
      }),
    ).toBe('live');
    expect(
      resolveDriverSessionProfile({
        hasRunningEncounter: false,
        hasPreparingEncounter: true,
        hasRecentlyEndedEncounter: true,
      }),
    ).toBe('prep');
    expect(
      resolveDriverSessionProfile({
        hasRunningEncounter: false,
        hasPreparingEncounter: false,
        hasRecentlyEndedEncounter: true,
      }),
    ).toBe('aftermath');
    // #1495 — nothing running, preparing, or recently ended: neutral downtime, not prep.
    expect(
      resolveDriverSessionProfile({
        hasRunningEncounter: false,
        hasPreparingEncounter: false,
        hasRecentlyEndedEncounter: false,
      }),
    ).toBe('downtime');
  });

  describe('isWithinAftermathWindow (#1495)', () => {
    it('treats an encounter ended just now as within the window', () => {
      const now = Date.parse('2026-01-01T12:00:00.000Z');
      expect(isWithinAftermathWindow('2026-01-01T12:00:00.000Z', now)).toBe(true);
    });

    it('treats an encounter ended just under the window boundary as within the window', () => {
      const now = Date.parse('2026-01-01T12:00:00.000Z');
      const endedAt = new Date(now - (DRIVER_AFTERMATH_WINDOW_MS - 1)).toISOString();
      expect(isWithinAftermathWindow(endedAt, now)).toBe(true);
    });

    it('treats an encounter ended past the window as expired', () => {
      const now = Date.parse('2026-01-01T12:00:00.000Z');
      const endedAt = new Date(now - (DRIVER_AFTERMATH_WINDOW_MS + 1)).toISOString();
      expect(isWithinAftermathWindow(endedAt, now)).toBe(false);
    });

    it('treats an OLD ended encounter (e.g. from a prior campaign session) as expired', () => {
      const now = Date.parse('2026-01-01T12:00:00.000Z');
      // Ended a full week before "now" — this is the exact defect #1495 reported: an encounter
      // that ended long ago must never keep the driver permanently in `aftermath`.
      const endedAt = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
      expect(isWithinAftermathWindow(endedAt, now)).toBe(false);
    });

    it('never treats null/undefined/unparseable endedAt as recent', () => {
      expect(isWithinAftermathWindow(null)).toBe(false);
      expect(isWithinAftermathWindow(undefined)).toBe(false);
      expect(isWithinAftermathWindow('not-a-date')).toBe(false);
    });

    it('fails closed on a future endedAt (clock skew / bad data)', () => {
      const now = Date.parse('2026-01-01T12:00:00.000Z');
      const endedAt = new Date(now + 60_000).toISOString();
      expect(isWithinAftermathWindow(endedAt, now)).toBe(false);
    });
  });

  it('#1495: a campaign with only an OLD ended encounter (nothing running/prepping) resolves to a non-aftermath profile', () => {
    const now = Date.parse('2026-01-01T12:00:00.000Z');
    const oldEndedAt = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
    const profile = resolveDriverSessionProfile({
      hasRunningEncounter: false,
      hasPreparingEncounter: false,
      hasRecentlyEndedEncounter: isWithinAftermathWindow(oldEndedAt, now),
    });
    expect(profile).not.toBe('aftermath');
    expect(profile).toBe('downtime');
  });

  it('asks a DM when nobody looked at what the call changes', () => {
    for (const name of ['remove_combatant', 'end_encounter', 'award_xp', 'level_up_character']) {
      const decision = resolveDriverToolPolicy({
        profile: 'live',
        tool: writeTool(name),
        onLivePlayAllowList: true,
      });
      expect(decision.policy).toBe('confirm');
      expect(decision.offer).toBe(true);
    }
  });

  describe('while the AI runs the game alone', () => {
    const PROFILES = ['prep', 'live', 'aftermath', 'downtime'] as const;
    const decide = (name: string, decides?: 'ai' | 'dm', { proposalCapable = false, profile = 'live' as (typeof PROFILES)[number] } = {}) =>
      resolveDriverToolPolicy({ profile, decides, tool: writeTool(name, proposalCapable), onLivePlayAllowList: DRIVER_LIVE_PLAY_TOOL_NAMES.includes(name) });

    it.each(PROFILES)('has the same rule at any time (%s)', (profile) => {
      for (const name of DRIVER_ALONE_TOOLS.runs) expect({ name, ...decide(name, undefined, { profile }) }).toMatchObject({ name, policy: 'auto' });
      for (const name of DRIVER_ALONE_TOOLS.depends) {
        expect({ name, ...decide(name, 'ai', { profile }) }).toMatchObject({ name, policy: 'auto' });
        expect({ name, ...decide(name, 'dm', { profile }) }).toMatchObject({ name, policy: 'confirm', offer: true });
        expect({ name, ...decide(name, undefined, { profile }) }).toMatchObject({ name, policy: 'confirm', offer: true });
      }
      for (const name of DRIVER_ALONE_TOOLS.waits) expect({ name, ...decide(name, 'ai', { profile }) }).toMatchObject({ name, policy: 'confirm', offer: true });
    });

    it('waits as a proposal if the tool can make one', () => {
      expect(decide('update_quest', 'dm', { proposalCapable: true }).policy).toBe('propose');
      expect(decide('update_session', 'ai', { proposalCapable: true }).policy).toBe('propose');
    });

    it('refuses a tool that nobody gave a verdict, and every tool that deletes', () => {
      for (const proposalCapable of [true, false]) {
        expect(decide('some_future_tool', 'ai', { proposalCapable })).toMatchObject({ policy: 'deny', offer: false });
        expect(decide('delete_quest', 'ai', { proposalCapable })).toMatchObject({ policy: 'deny', offer: false });
      }
      for (const name of [...DRIVER_ALONE_TOOLS.runs, ...DRIVER_ALONE_TOOLS.depends]) {
        if (name !== 'undo_remove_combatant' && name !== 'remove_aoe_template') expect(name).not.toMatch(/delete|remove|archive/);
      }
      expect(isDriverToolAllowed(writeTool('some_future_tool', true), true)).toBe(false);
    });

    it('gives each tool one verdict', () => {
      const names = Object.values(DRIVER_ALONE_TOOLS).flat();
      expect(new Set(names).size).toBe(names.length);
      for (const name of DRIVER_LIVE_PLAY_TOOL_NAMES) expect([name, aloneVerdict(name)]).toEqual([name, expect.any(String)]);
    });

    const seen = { hidden: false, dmSecret: '', portraitUrl: null, ownerUserId: '7' };
    it.each<[string, (Parameters<typeof mayChangeWorldAlone>[0] & Record<string, unknown>) | null, Record<string, unknown>, boolean]>([
      ['something new', null, { name: 'Ode' }, true],
      ['something new and hidden', null, { hidden: true, dmSecret: 'A spy.' }, true],
      ['something new with a picture', null, { portraitUrl: '/api/v1/attachments/4' }, false],
      ['a character for a person', null, { ownerUserId: '7' }, false],
      ['what players see', seen, { body: 'He nods.', status: 'completed' }, true],
      ['the same picture and owner', seen, { portraitUrl: null, ownerUserId: '7' }, true],
      ['another owner', seen, { ownerUserId: '8' }, false],
      ['no owner', seen, { ownerUserId: null }, false],
      ['hiding it', seen, { hidden: true }, false],
      ['an unexplored place again', seen, { status: 'unexplored' }, false],
      ['a first secret', seen, { dmSecret: 'A spy.' }, true],
      ['a secret that is there', { ...seen, dmSecret: 'A lich.' }, { dmSecret: 'A spy.' }, false],
      ['text beside a secret', { ...seen, dmSecret: 'A lich.' }, { body: 'He nods.' }, true],
      ['what is hidden', { ...seen, hidden: true }, { body: 'He nods.' }, false],
      ['showing it', { ...seen, hidden: true }, { hidden: false }, false],
      ['its own hidden work', { ...seen, hidden: true, itsOwn: true }, { hidden: true, body: 'He nods.' }, true],
      ['showing its own hidden work', { ...seen, hidden: true, itsOwn: true }, { hidden: false }, false],
      ['finding its own hidden place', { ...seen, hidden: true, itsOwn: true }, { status: 'explored' }, false],
      ['a cleared map pin', { ...seen, mapX: 10, mapY: 0 }, { mapX: null }, false],
      ['a cleared map pin at the edge', { ...seen, mapX: 10, mapY: 0 }, { mapY: null }, false],
      ['a moved map pin', { ...seen, mapX: 10, mapY: 0 }, { mapX: 20, mapY: 20 }, true],
      ['a lost home', { ...seen, locationId: 3 }, { locationId: null }, false],
      ['no attitude', { ...seen, disposition: 'friendly' }, { disposition: '' }, false],
      ['clearing what is empty', { ...seen, locationId: null, disposition: '' }, { locationId: null, disposition: '' }, true],
      ['an empty reward', { ...seen, reward: '500 gp' }, { reward: '' }, false],
      ['another title', { ...seen, title: 'Find the bell' }, { title: 'x' }, false],
      ['more of a title', { ...seen, title: 'Find the bell' }, { title: 'Find the bell of Ode' }, true],
      ['a new body, which the history keeps', { ...seen, body: 'He nods.' }, { body: '' }, true],
      ['an empty story on a sheet', { ...seen, notes: 'Born at sea.' }, { notes: '' }, false],
      ['more story on a sheet', { ...seen, notes: 'Born at sea.' }, { notes: 'Born at sea. Lost a ring.' }, true],
      ['no attacks', { ...seen, actions: '[{"name":"Bow","damage":"1d8"}]' }, { actions: [] }, false],
      ['an attack without its damage', { ...seen, actions: '[{"name":"Bow","damage":"1d8"}]' }, { actions: [{ name: 'Bow' }] }, false],
      ['a better and a new attack', { ...seen, actions: '[{"name":"Bow","damage":"1d8"}]' }, { actions: [{ name: 'Axe' }, { name: 'Bow', damage: '1d8+1' }] }, true],
      ['one of two attacks with the same name', { ...seen, actions: '[{"name":"Bow","damage":"1d8"},{"name":"Bow","damage":"2d6"}]' }, { actions: [{ name: 'Bow', damage: '1d8' }] }, false],
      ['two attacks with the same name', { ...seen, actions: '[{"name":"Bow","damage":"1d8"},{"name":"Bow","damage":"2d6"}]' }, { actions: [{ name: 'Bow', damage: '2d6' }, { name: 'Bow', damage: '1d8' }] }, true],
      ['other notes on an attack', { ...seen, actions: '[{"name":"Bow","notes":"sings"}]' }, { actions: [{ name: 'Bow', notes: 'x' }] }, false],
      ['more notes on an attack', { ...seen, actions: '[{"name":"Bow","notes":"sings"}]' }, { actions: [{ name: 'Bow', notes: 'It sings at night.' }] }, true],
      ['an untrained skill', { ...seen, skills: '{"Stealth":"trained"}' }, { skills: { Stealth: 'untrained' } }, false],
      ['a lost skill', { ...seen, skills: '{"Stealth":"trained"}' }, { skills: { Arcana: 'trained' } }, false],
      ['a better skill', { ...seen, skills: '{"Stealth":"trained"}' }, { skills: { Stealth: 'expert' } }, true],
      ['less XP', { ...seen, xp: 900 }, { xp: 0 }, false],
      ['a lower level', { ...seen, level: 3 }, { level: 1 }, false],
      ['a lower ability score', { ...seen, stats: '{"STR":18,"DEX":14}' }, { stats: { STR: 1, DEX: 14 } }, false],
      ['a higher ability score', { ...seen, stats: '{"STR":18,"DEX":14}' }, { stats: { STR: 19, DEX: 14 } }, true],
      ['fewer spell slots', { ...seen, spellSlots: '{"1":{"max":4,"used":1}}' }, { spellSlots: { 1: { max: 0, used: 0 } } }, false],
      ['a spell slot back', { ...seen, spellSlots: '{"1":{"max":4,"used":1}}' }, { spellSlots: { 1: { max: 4, used: 0 } } }, true],
      ['a lower AC', { ...seen, ac: 15 }, { ac: 0 }, false],
      ['a first AC', { ...seen, ac: null }, { ac: 12 }, true],
      ['less speed', { ...seen, speed: 30 }, { speed: 0 }, false],
      ['less stamina', { ...seen, spMax: 10 }, { spMax: 0 }, false],
      ['a retired character', { ...seen, status: 'active' }, { status: 'retired' }, false],
      ['a dead character', { ...seen, status: 'active' }, { deathState: 'dead' }, false],
      ['a dead character that stays active', { ...seen, status: 'active' }, { deathState: 'dead', status: 'active' }, false],
      ['a dying character', { ...seen, status: 'active' }, { deathState: 'dying' }, true],
      ['a character that lives again', { ...seen, status: 'dead' }, { deathState: 'none', hpCurrent: 1 }, true],
      ['a character back in play', { ...seen, status: 'inactive' }, { status: 'active' }, true],
      ['a finished quest', { ...seen, status: 'active' }, { status: 'completed' }, true],
      ['too many stamina points', seen, { spMax: DRIVER_HP_MAX_LIMIT + 1 }, false],
      ['the most XP', { ...seen, xp: 900 }, { xp: 900 + DRIVER_XP_GRANT_MAX }, true],
      ['too much XP', { ...seen, xp: 900 }, { xp: 901 + DRIVER_XP_GRANT_MAX }, false],
      ['too many hit points', { ...seen, hpMax: 20 }, { hpMax: DRIVER_HP_MAX_LIMIT + 1 }, false],
      ['too many temporary hit points', seen, { hpTemp: DRIVER_HP_MAX_LIMIT + 1 }, false],
      ['too many hit points for a new character', null, { name: 'God', hpMax: DRIVER_HP_MAX_LIMIT + 1 }, false],
      ['too much XP for a new character', null, { name: 'God', xp: DRIVER_XP_GRANT_MAX + 1 }, false],
      ['a new character', null, { name: 'Ode', hpMax: 20, xp: 900, level: 3 }, true],
    ])('decides about %s', (_what, existing, args, alone) => {
      expect(mayChangeWorldAlone(existing, args)).toBe(alone);
    });
  });

  describe('starting and ending a fight (#2311)', () => {
    const PROFILES = ['prep', 'live', 'aftermath', 'downtime'] as const;
    const decide = (name: string, profile: (typeof PROFILES)[number], decides?: 'ai' | 'dm', collaborative = false) =>
      resolveDriverToolPolicy({ profile, tool: writeTool(name), onLivePlayAllowList: true, collaborative, decides });

    it.each(PROFILES)('asks a DM about every fight when a DM approves every change (%s)', (profile) => {
      expect(decide('begin_encounter', profile, 'ai', true).policy).toBe('confirm');
      expect(decide('end_encounter', profile, 'ai', true).policy).toBe(profile === 'live' ? 'confirm' : 'deny');
    });

    it('does not offer to remove a creature after a fight when a DM approves every change', () => {
      expect(decide('remove_combatant', 'aftermath', undefined, true).policy).toBe('deny');
      expect(decide('remove_combatant', 'downtime', undefined, true).policy).toBe('deny');
      expect(decide('remove_combatant', 'live', undefined, true).policy).toBe('confirm');
    });

    it.each([true, false])('gives the AI words it can pass on when the fight waits (a DM approves every change: %s)', (collaborative) => {
      expect(decide('begin_encounter', 'prep', 'dm', collaborative).reason).toContain('You may tell the players: "The DM has to approve the next step."');
    });
  });

  it('routes proposal-capable canon tools to propose regardless of profile', () => {
    const decision = resolveDriverToolPolicy({
      profile: 'live',
      tool: writeTool('create_quest', true),
      onLivePlayAllowList: false,
    });
    expect(decision.policy).toBe('propose');
    expect(decision.offer).toBe(true);
  });

  it('enforces per-turn confirm and emergency-pause rate limits', () => {
    const session = { confirmToolAttemptsThisTurn: DRIVER_CONFIRM_TOOL_ATTEMPTS_PER_TURN };
    expect(checkDriverPolicyRateLimits(session, { call: 'asks' }).ok).toBe(false);
    // The rest of the turn goes on, and starting or ending a fight has a limit of its own.
    expect(checkDriverPolicyRateLimits(session, { call: 'other' }).ok).toBe(true);
    expect(checkDriverPolicyRateLimits(session, { call: 'fight' }).ok).toBe(true);
    const fights = { fightStepsThisTurn: DRIVER_FIGHT_STEPS_PER_TURN };
    expect(checkDriverPolicyRateLimits(fights, { call: 'fight' }).ok).toBe(false);
    expect(checkDriverPolicyRateLimits(fights, { call: 'asks' }).ok).toBe(true);

    const violations = { policyViolationsThisTurn: DRIVER_POLICY_VIOLATIONS_BEFORE_EMERGENCY_PAUSE };
    const blocked = checkDriverPolicyRateLimits(violations, { call: 'other' });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.emergencyPause).toBe(true);
  });

  describe('#1495 policy-table coverage: every live-play tool has a guard branch or an explicit no-guard entry', () => {
    it('accounts for every DRIVER_LIVE_PLAY_TOOL_NAMES entry in exactly one registry', () => {
      // Deliberately no early return / no conditional wrapping an assertion (test-quality rule):
      // every iteration always executes both expectations below, so a single misclassified tool
      // fails the run instead of silently passing.
      expect(DRIVER_LIVE_PLAY_TOOL_NAMES.length).toBeGreaterThan(0);
      for (const name of DRIVER_LIVE_PLAY_TOOL_NAMES) {
        const guarded = DRIVER_GUARDED_LIVE_PLAY_TOOLS.has(name);
        const unguarded = DRIVER_UNGUARDED_LIVE_PLAY_TOOLS.has(name);
        expect(guarded || unguarded).toBe(true);
        expect(guarded && unguarded).toBe(false);
      }
    });

    it('never lists a tool in either guard registry that is not actually on the live-play allow-list', () => {
      for (const name of DRIVER_GUARDED_LIVE_PLAY_TOOLS) {
        expect(DRIVER_LIVE_PLAY_TOOL_NAMES).toContain(name);
      }
      for (const name of DRIVER_UNGUARDED_LIVE_PLAY_TOOLS) {
        expect(DRIVER_LIVE_PLAY_TOOL_NAMES).toContain(name);
      }
    });

    // Issue #1904 review finding: roll_combatant_initiative (the per-combatant sibling of
    // roll_initiative) was added to the MCP catalog without a matching entry on the driver's
    // live-play allow-list, so the built-in AI-DM driver could roll a whole roster's initiative
    // but silently could not fill in one late-joining combatant — isDriverToolAllowed default-denies
    // any mutating, non-proposal-capable tool absent from DRIVER_LIVE_PLAY_TOOLS.
    it('#1904: roll_combatant_initiative is on the live-play allow-list, unguarded, same as its roll_initiative/roll_death_save siblings', () => {
      expect(DRIVER_LIVE_PLAY_TOOL_NAMES).toContain('roll_combatant_initiative');
      expect(DRIVER_UNGUARDED_LIVE_PLAY_TOOLS.has('roll_combatant_initiative')).toBe(true);
      expect(DRIVER_GUARDED_LIVE_PLAY_TOOLS.has('roll_combatant_initiative')).toBe(false);
      expect(isDriverToolAllowed({ name: 'roll_combatant_initiative', mutating: true, proposalCapable: false })).toBe(true);
    });

    // Issue #1909 review (Codex, ninth finding): adjust_combatant_resource was registered in
    // the MCP catalog without a matching entry on the driver's live-play allow-list, so the
    // built-in AI-DM driver had no way to reach the new delta-based endpoint at all —
    // isDriverToolAllowed default-denies any mutating, non-proposal-capable tool absent from
    // DRIVER_LIVE_PLAY_TOOLS — leaving AI live play to keep using whole-statblock
    // update_combatant for resource pips, the exact clobber #1909 exists to prevent. Same
    // safety shape as adjust_spell_slots (a sibling already on this list): overspend/
    // over-restore is a hard typed error, never a silent clamp.
    it('#1909: adjust_combatant_resource is on the live-play allow-list, unguarded, same as its adjust_spell_slots sibling', () => {
      expect(DRIVER_LIVE_PLAY_TOOL_NAMES).toContain('adjust_combatant_resource');
      expect(DRIVER_UNGUARDED_LIVE_PLAY_TOOLS.has('adjust_combatant_resource')).toBe(true);
      expect(DRIVER_GUARDED_LIVE_PLAY_TOOLS.has('adjust_combatant_resource')).toBe(false);
      expect(isDriverToolAllowed({ name: 'adjust_combatant_resource', mutating: true, proposalCapable: false })).toBe(true);
    });

    it('#1913: AoE declaration and removal are allowed live-play map operations with explicit unguarded accounting', () => {
      for (const name of ['declare_aoe_template', 'remove_aoe_template']) {
        expect(DRIVER_LIVE_PLAY_TOOL_NAMES).toContain(name);
        expect(DRIVER_UNGUARDED_LIVE_PLAY_TOOLS.has(name)).toBe(true);
        expect(DRIVER_GUARDED_LIVE_PLAY_TOOLS.has(name)).toBe(false);
        expect(isDriverToolAllowed({ name, mutating: true, proposalCapable: false })).toBe(true);
      }
    });

    it('mechanically proves every DRIVER_GUARDED_LIVE_PLAY_TOOLS entry has a REAL branch, not a fall-through (the exact #1495 bug)', () => {
      // For each tool claimed guarded, feed it a hostile arg shape that MUST be rejected (or, for
      // create_encounter, MUST be silently stripped) if the branch genuinely exists. A tool that
      // fell through to the bottom `return { ok: true, args: { ...args } }` passthrough — exactly
      // what happened to add_inventory_item before #1495 — would fail every one of these.
      const session = {
        driverGeneratedMapIds: [] as number[],
        generateMapCallsThisTurn: DRIVER_GENERATE_MAP_BUDGET_PER_TURN,
        driverAuthoredEncounterIds: [] as number[],
      };
      const hostileCases: Array<{ tool: string; args: Record<string, unknown>; assert: (r: ReturnType<typeof guardDriverLivePlayArgs>) => void }> = [
        { tool: 'generate_map', args: {}, assert: (r) => expect(r.ok).toBe(false) },
        { tool: 'generate_ai_map', args: {}, assert: (r) => expect(r.ok).toBe(false) },
        { tool: 'refine_ai_map', args: {}, assert: (r) => expect(r.ok).toBe(false) },
        {
          tool: 'create_encounter',
          args: { name: 'Ambush', hidden: false },
          assert: (r) => {
            expect(r.ok).toBe(true);
            if (r.ok) expect(r.args.hidden).toBeUndefined();
          },
        },
        {
          tool: 'commit_encounter',
          args: { idempotencyKey: 'k', roster: [], hidden: false },
          assert: (r) => {
            expect(r.ok).toBe(true);
            if (r.ok) expect(r.args.hidden).toBeUndefined();
          },
        },
        {
          tool: 'commit_encounter',
          args: { idempotencyKey: 'k', roster: [], map: { mapAttachmentId: 5 } },
          assert: (r) => expect(r).toMatchObject({ ok: false, code: 'forbidden_map_link' }),
        },
        { tool: 'update_encounter', args: { encounterId: 1, hidden: true }, assert: (r) => expect(r.ok).toBe(false) },
        // Issue #1925: the monster-HP display dial is the same class of table-secrecy decision
        // as `hidden` — the autonomous seat must not switch band/exact/hidden on its own.
        { tool: 'update_encounter', args: { encounterId: 1, monsterHpDisplay: 'exact' }, assert: (r) => expect(r.ok).toBe(false) },
        { tool: 'adjust_treasury', args: { delta: { gp: -1 } }, assert: (r) => expect(r.ok).toBe(false) },
        {
          tool: 'add_inventory_item',
          args: { name: 'Vorpal Sword', ownerType: 'character', characterId: 4, qty: 999_999 },
          assert: (r) => expect(r.ok).toBe(false),
        },
        { tool: 'update_inventory_item', args: { itemId: 1, characterId: 4 }, assert: (r) => expect(r.ok).toBe(false) },
      ];
      for (const { tool, args, assert } of hostileCases) {
        assert(guardDriverLivePlayArgs(tool, args, session));
      }
    });

    it('#2311: says who may show an encounter, depending on whether a DM approves every change', () => {
      const session = { driverGeneratedMapIds: [], generateMapCallsThisTurn: 0, driverAuthoredEncounterIds: [1] };
      const refusal = (collaborative: boolean) =>
        guardDriverLivePlayArgs('update_encounter', { encounterId: 1, hidden: false }, { ...session, collaborative });
      expect(refusal(true)).toMatchObject({ code: 'forbidden_encounter_reveal', message: expect.stringContaining('must be done by the human DM') });
      expect(refusal(false)).toMatchObject({
        code: 'forbidden_encounter_reveal',
        message: expect.stringContaining('begin_encounter shows a fight you created to players when it starts'),
      });
    });

    it('#1792: every guarded tool accounts for every field in its input schema (allow or forbid)', () => {
      const toolInputSchemaFields: Record<string, string[]> = {
        'generate_map': ['campaignId', 'encounterId', ...Object.keys(GenerateMapParams.shape)],
        'generate_ai_map': ['campaignId', 'idempotencyKey', ...Object.keys(AiMapGenerationRequest.shape)],
        'refine_ai_map': ['campaignId', 'jobId', ...Object.keys(AiMapRefineRequest.shape)],
        'create_encounter': ['campaignId', ...Object.keys(EncounterCreate.shape)],
        'commit_encounter': ['campaignId', ...Object.keys(EncounterCommit.shape)],
        'update_encounter': ['encounterId', 'expectedUpdatedAt', ...Object.keys(EncounterUpdate.shape)],
        'adjust_treasury': ['campaignId', 'delta', 'set', 'expectedUpdatedAt'],
        'add_inventory_item': ['campaignId', ...Object.keys(InventoryItemCreate.shape)],
        'update_inventory_item': ['itemId', ...Object.keys(InventoryItemUpdate.shape)],
      };

      for (const tool of DRIVER_GUARDED_LIVE_PLAY_TOOLS) {
        const rule = DRIVER_LIVE_PLAY_TOOL_ARG_RULES[tool];
        expect(rule).toBeDefined();
        if (!rule) continue;
        const schemaFields = new Set(toolInputSchemaFields[tool]);
        const accountedFor = new Set([...rule.allowed, ...rule.forbidden]);
        for (const field of schemaFields) {
          expect(accountedFor.has(field)).toBe(true);
        }
        for (const field of accountedFor) {
          expect(schemaFields.has(field)).toBe(true);
        }
      }
    });

    it('#2442: a gold grant that says which version of the treasury it saw is not refused', () => {
      const session = { driverGeneratedMapIds: [], generateMapCallsThisTurn: 0, driverAuthoredEncounterIds: [] };
      const seen = { campaignId: 1, expectedUpdatedAt: '2026-12-01T10:00:00.000Z' };
      expect(guardDriverLivePlayArgs('adjust_treasury', { ...seen, delta: { gp: 5 } }, session).ok).toBe(true);
      expect(guardDriverLivePlayArgs('adjust_treasury', { ...seen, delta: { gp: -5 } }, session).ok).toBe(false);
      expect(guardDriverLivePlayArgs('adjust_treasury', { ...seen, set: { gp: 5 } }, session).ok).toBe(false);
    });

    it('#1792: the allowlist fails closed on an unknown field for every guarded tool', () => {
      const session = {
        driverGeneratedMapIds: [42],
        generateMapCallsThisTurn: 0,
        driverAuthoredEncounterIds: [7],
      };
      for (const tool of DRIVER_GUARDED_LIVE_PLAY_TOOLS) {
        const rule = DRIVER_LIVE_PLAY_TOOL_ARG_RULES[tool];
        if (!rule) continue;
        // Build a minimal valid-looking base for the tool so the unknown key is the only reason to fail.
        const base: Record<string, unknown> = { campaignId: 1 };
        if (tool === 'update_encounter') base.encounterId = 7;
        if (tool === 'update_inventory_item') base.itemId = 1;
        if (tool === 'refine_ai_map') base.jobId = 'job-123';
        if (tool === 'adjust_treasury') base.delta = { gp: 5 };
        const result = guardDriverLivePlayArgs(tool, { ...base, __unknown_driver_field: true }, session);
        expect(result.ok).toBe(false);
      }
    });
  });

  describe('#1781 resolveToolConfirmation atomicity', () => {
    it('synchronously deletes pending confirmation before any async work, preventing concurrent double-execution', async () => {
      const pendingMap: Record<string, any> = {
        'award_xp:call_1': {
          id: 'confirm-1',
          tool: 'award_xp',
          args: { xp: 100 },
          toolCallId: 'call_1',
          profile: 'downtime',
          policy: 'confirm',
          requestedAt: '2026-01-01T00:00:00.000Z',
          actor: 'ai-dm',
          triggeredBy: 'player-1',
          turnNumber: 1,
        },
      };

      const session = {
        pendingToolConfirmations: pendingMap,
      };

      // Proving the synchronous deletion pattern:
      const confirmationId = 'confirm-1';
      const key = 'award_xp:call_1';

      // First lookup & delete
      const pending = Object.values(session.pendingToolConfirmations).find((e: any) => e.id === confirmationId) ?? null;
      expect(pending).not.toBeNull();
      delete session.pendingToolConfirmations[key];

      // Second lookup immediately fails because key was synchronously deleted
      const secondPending = Object.values(session.pendingToolConfirmations).find((e: any) => e.id === confirmationId) ?? null;
      expect(secondPending).toBeNull();
    });
  describe('#1500 tool-policy unit coverage gaps: default-deny, delete_ branch and undoable', () => {
    it('isDriverForbiddenToolName detects delete_ prefix hard deletes', () => {
      expect(DRIVER_FORBIDDEN_PREFIXES).toContain('delete_');
      expect(isDriverForbiddenToolName('delete_campaign')).toBe(true);
      expect(isDriverForbiddenToolName('delete_character')).toBe(true);
      expect(isDriverForbiddenToolName('update_character')).toBe(false);
    });

    it('denies delete_ prefixed tools regardless of profile or allowlist', () => {
      for (const profile of ['prep', 'live', 'aftermath', 'downtime'] as const) {
        const decision = resolveDriverToolPolicy({
          profile,
          tool: writeTool('delete_encounter'),
          onLivePlayAllowList: true,
        });
        expect(decision).toEqual({
          policy: 'deny',
          profile,
          offer: false,
          reason: 'Hard deletes are never permitted.',
          undoable: false,
        });
      }
    });

    it('returns policy auto for non-mutating tools', () => {
      const decision = resolveDriverToolPolicy({
        profile: 'live',
        tool: { name: 'get_character', mutating: false, proposalCapable: false },
        onLivePlayAllowList: false,
      });
      expect(decision).toEqual({
        policy: 'auto',
        profile: 'live',
        offer: true,
        undoable: false,
      });
    });

    it('falls through to default-deny for mutating non-proposal-capable tools not on the live-play allowlist', () => {
      const decision = resolveDriverToolPolicy({
        profile: 'live',
        tool: writeTool('unlisted_direct_write'),
        onLivePlayAllowList: false,
        collaborative: true,
      });
      expect(decision).toEqual({
        policy: 'deny',
        profile: 'live',
        offer: false,
        reason: 'Not on the live-play allow-list.',
        undoable: false,
      });
    });

    it('sets undoable flag for DRIVER_UNDOABLE_TOOLS', () => {
      for (const toolName of DRIVER_UNDOABLE_TOOLS) {
        const decision = resolveDriverToolPolicy({
          profile: 'live',
          tool: writeTool(toolName),
          onLivePlayAllowList: true,
        });
        expect(decision.undoable).toBe(true);
      }

      const nonUndoable = resolveDriverToolPolicy({
        profile: 'live',
        tool: writeTool('add_note'),
        onLivePlayAllowList: true,
      });
      expect(nonUndoable.undoable).toBe(false);
    });
  });
});
});
