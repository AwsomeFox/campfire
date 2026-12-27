import { z } from 'zod';
import { AiDmToolConfirmation, type DriverSessionProfile, type DriverToolPolicyClass } from '@campfire/schema';
import type { DriverTool } from '../mcp/mcp-tools';
import { fromJsonText } from '../../common/json';
import { isDriverPreview } from './driver-turn-journal';

// #1495 — DriverSessionProfile / DriverToolPolicyClass are defined in @campfire/schema (not
// here) because the web tool-confirmation queue also needs them: AGENTS.md requires shared
// domain shapes to live in the schema package rather than be redefined independently on each
// side, which is exactly what let the web's copy silently drift out of sync with this file's.
// Re-exported so every existing import of these two names from THIS module keeps working.
export type { DriverSessionProfile, DriverToolPolicyClass };

/**
 * `aftermath` is intentionally NOT the campaign's steady state: see
 * {@link resolveDriverSessionProfile} and {@link DRIVER_AFTERMATH_WINDOW_MS}.
 */

/** Inputs for resolving the active session profile from encounter state. */
export interface DriverSessionProfileInput {
  hasRunningEncounter: boolean;
  hasPreparingEncounter: boolean;
  /**
   * Whether an encounter ended RECENTLY — within {@link DRIVER_AFTERMATH_WINDOW_MS} of now
   * (#1495). This is NOT "has any encounter in this campaign ever ended": that reading made
   * `aftermath`, and its auto-executed economy tools, the permanent steady state for the rest
   * of the campaign's life the moment a single fight finished. Callers must apply the recency
   * window themselves (see {@link isWithinAftermathWindow}) before setting this flag.
   */
  hasRecentlyEndedEncounter: boolean;
}

/** Context passed to {@link resolveDriverToolPolicy}. */
export interface DriverToolPolicyContext {
  profile: DriverSessionProfile;
  tool: Pick<DriverTool, 'name' | 'mutating' | 'proposalCapable'>;
  /** Whether the tool is on the explicit live-play allow-list (default-deny writes). */
  onLivePlayAllowList: boolean;
  /**
   * Co-DM mode, stored as the "collaborative" flag (#1051): the AI runs the game and a person
   * approves. Every change waits for a DM unless it is in {@link DRIVER_CO_DM_SAFE_TOOLS}.
   */
  collaborative?: boolean;
  /**
   * For a call that starts or ends a fight ({@link DRIVER_FIGHT_TOOLS}, #2311): `alone` when players
   * can already see the fight or the AI created it, `ask_dm` when a person prepared it and it is
   * hidden. Left out when the fight is not known; the call then follows the table below.
   */
  fight?: 'alone' | 'ask_dm';
  /**
   * For {@link DRIVER_ALONE_TOOLS} while nobody approves the AI's changes: `alone` when the change is
   * the AI's own to make, `ask_dm` when it touches or shows something players cannot see. Left out in
   * co-DM mode and when the call is not one of these; it then follows the table below.
   */
  world?: 'alone' | 'ask_dm';
}

/** Result of evaluating a tool call against policy (#474). */
export interface DriverToolPolicyDecision {
  policy: DriverToolPolicyClass;
  profile: DriverSessionProfile;
  /** When true the model may see the tool in its schema for this turn. */
  offer: boolean;
  /** Human-readable reason when policy is deny or confirm. */
  reason?: string;
  /** Whether a successful commit can be reversed with undo_action (#414). */
  undoable: boolean;
}

/**
 * A DM-reviewed, single-use execution grant for a queued confirm-policy tool (#474). Stored as JSON
 * and read back with this schema after a restart (#2292). Everything added here to the public shape
 * is internal and never sent to a client.
 */
export const AiDmPendingToolConfirmation = AiDmToolConfirmation.extend({
  /**
   * Internal lifecycle marker for a chain this confirmation temporarily kept beyond preview TTL.
   * It is shared by every queued confirmation for that chain, so release waits for the final
   * owner even when an earlier confirmation performed the false-to-true transition.
   */
  retainedActionChain: z.object({ encounterId: z.number().int(), chainId: z.string() }).optional(),
  /** Internal: where the result in `summary` is stored, and which turn it fits (#2275). */
  storedResult: z
    .object({
      encounterId: z.number().int(),
      chainId: z.string(),
      fits: z.object({
        rolledIn: z.object({
          status: z.string(),
          round: z.number(),
          turnPhase: z.string(),
          currentCombatantId: z.number().nullable(),
        }),
        nextTurnRound: z.number().nullable(),
        afterWaitingTurns: z.number().nullable(),
      }),
    })
    .optional(),
  /**
   * Internal marker of which aftermath window identity (encounterId + endedAt) this confirmation
   * was queued against (#1781 / #1495).
   */
  aftermathGrantWindow: z.object({ encounterId: z.number().int(), endedAt: z.string() }).optional(),
  /** Internal: the lines in the story that say this change waits (#2309). */
  transcriptEventIds: z.array(z.string()).optional(),
  /** Internal: queued while a DM had asked to approve every change (#2303). */
  everyChangeWaited: z.boolean().optional(),
  /**
   * Internal: this DM approved it and it is running now. Saved before the change is made, so an entry
   * that still says so after a restart may or may not have happened (#2292). `approvedBy` is their
   * name and user id, for a person to read in the audit log.
   */
  applying: z.object({ approvedBy: z.string() }).optional(),
});
export type AiDmPendingToolConfirmation = z.infer<typeof AiDmPendingToolConfirmation>;

/** Tool-name prefixes the driver seat may never call — every hard delete, even proposed. */
export const DRIVER_FORBIDDEN_PREFIXES = ['delete_'] as const;

/** Per-turn cap on map-generation tools (#488 / #474). */
export const DRIVER_GENERATE_MAP_BUDGET_PER_TURN = 1;
/** Per-call treasury grant cap (per denomination) for autonomous live play. */
export const DRIVER_TREASURY_GRANT_MAX_PER_DENOMINATION = 10_000;
/**
 * Per-call cap on the `qty` an autonomous `add_inventory_item` grant may create in one call
 * (#1495) — mirrors {@link DRIVER_TREASURY_GRANT_MAX_PER_DENOMINATION}'s per-call bound for
 * treasury. Without this a single call could mint an arbitrarily large stack of an item
 * (the schema-level `qty` field has no upper bound; it is deliberately unbounded for a human
 * DM's own writes).
 */
export const DRIVER_INVENTORY_GRANT_MAX_QTY = 100;
/** The most XP one gift may add to a character without a DM. A fight at the highest levels stays below it. */
export const DRIVER_XP_GRANT_MAX = 100_000;
/** The most maximum hit points the AI may give a character without a DM. */
export const DRIVER_HP_MAX_LIMIT = 1_000;
/**
 * Cumulative cap on treasury granted (summed across every denomination and every
 * `adjust_treasury` call) during one `aftermath` window (#1781 / #1495).
 */
export const DRIVER_TREASURY_SESSION_GRANT_CAP = 50_000;
/**
 * Cumulative cap on inventory `qty` granted (summed across every `add_inventory_item` and
 * `update_inventory_item` call) during one `aftermath` window (#1781 / #1495).
 */
export const DRIVER_INVENTORY_SESSION_GRANT_CAP = 1_000;
/**
 * Recency window for the post-combat `aftermath` profile (#1495). An encounter's `endedAt`
 * must fall within this many milliseconds of "now" for the driver to still treat play as the
 * immediate aftermath of that fight. Once the window elapses, {@link resolveDriverSessionProfile}
 * steps back down to the neutral `downtime` profile on its own — `aftermath` is a brief
 * post-combat window, not the campaign's permanent steady state.
 */
export const DRIVER_AFTERMATH_WINDOW_MS = 30 * 60 * 1000;
/**
 * Max confirm-policy tool calls queued or attempted per driver turn (#474). Fights the AI starts or
 * ends without a DM count as well, so it cannot do that in a loop (#2311).
 */
export const DRIVER_CONFIRM_TOOL_ATTEMPTS_PER_TURN = 3;
/** Policy violations (deny / rate-limit / guard reject) before an emergency pause (#474). */
export const DRIVER_POLICY_VIOLATIONS_BEFORE_EMERGENCY_PAUSE = 5;
/** Max unconsumed confirm-policy grants held in a session at once (#474). */
export const MAX_PENDING_TOOL_CONFIRMATIONS = 20;

/**
 * The only writing tools that run without a DM's approval in co-DM mode (#1051), because they
 * change nothing in the game: a roll is a number until something applies it, and an AI map preview
 * lives in memory until a person attaches it. The rolls go to the DMs only, see
 * {@link RequestUser.dmOnlyRolls}.
 *
 * Every other change waits, including a tool nobody thought of here. Rolls that also write their
 * result (initiative, death saves, an answered check request) are changes and do not belong here.
 * `resolve_action` is not here either: the driver rolls it first and lets the result wait (#2275).
 */
export const DRIVER_CO_DM_SAFE_TOOLS: ReadonlySet<string> = new Set([
  'roll_dice',
  'roll_action_dice',
  'roll_check',
  'saving_throw',
  'roll_creature_check',
  'generate_ai_map',
  'refine_ai_map',
]);

/**
 * Whether a call asks for a change, and not only for a lookup, a roll or a preview (#2452). A tool that
 * does not exist counts, because nobody knows what the AI wanted with it.
 */
export function asksForChange(
  tool: Pick<DriverTool, 'mutating'> | undefined,
  name: string,
  args: Record<string, unknown>,
): boolean {
  return !tool || (tool.mutating && !DRIVER_CO_DM_SAFE_TOOLS.has(name) && !isDriverPreview(name, args));
}

/** Changes of turn: a result rolled while one of these waits may be meant for the turn after it (#2275). */
export const DRIVER_TURN_CHANGE_TOOLS: ReadonlySet<string> = new Set(['begin_encounter', 'next_turn', 'end_turn', 'undo_turn']);

/** Starting and ending a fight: the AI may do this without a DM, depending on the fight (#2311). */
export const DRIVER_FIGHT_TOOLS: ReadonlySet<string> = new Set(['begin_encounter', 'end_encounter']);

/**
 * Changes to the world, and rewards, that the AI makes without a DM while it runs the game alone. The
 * driver decides per call whether it may ({@link DriverToolPolicyContext.world}). Adding an objective
 * and changing its text are in no other list, so in co-DM mode they stay refused.
 */
export const DRIVER_ALONE_TOOLS: ReadonlySet<string> = new Set([
  'create_quest',
  'update_quest',
  'set_quest_status',
  'add_objective',
  'update_objective',
  'check_objective',
  'set_npc_disposition',
  'set_faction_reputation',
  'upsert_npc',
  'upsert_location',
  'set_location_discovery',
  'upsert_character',
  'level_up_character',
  'award_xp',
  'adjust_treasury',
  'add_inventory_item',
  'update_inventory_item',
  'apply_encounter_aftermath_xp',
  'transfer_encounter_aftermath_loot',
  'update_encounter_aftermath_quest',
]);

/** What {@link mayChangeWorldAlone} looks at in a quest, NPC, place or character that exists. */
export interface WorldEntity {
  hidden: boolean;
  dmSecret: string;
  portraitUrl?: string | null;
  ownerUserId?: string | null;
  xp?: number;
  level?: number;
  hpMax?: number;
}

/** Text of a quest, NPC, place, character or item that no history keeps. The history has the body. */
const TEXT_WITHOUT_HISTORY = ['name', 'title', 'reward', 'role', 'kind', 'species', 'className', 'background', 'notes'] as const;
/** What an update of a character sheet replaces as a whole. The row holds it as JSON. */
const SHEET_LISTS = [
  'actions', 'skills', 'weaponProficiencies', 'saveProficiencies', 'resistances', 'vulnerabilities', 'immunities', 'spellSlots',
] as const;

/** Whether everything that `before` holds is still there in `after`. It may have another value. */
function stillThere(before: unknown, after: unknown): boolean {
  if (!before) return true;
  if (after === undefined || after === null || after === '') return false;
  if (Array.isArray(before)) {
    const name = (entry: unknown) => (entry as { name?: unknown } | null)?.name ?? entry;
    return Array.isArray(after) && before.every((old) => after.some((entry) => name(entry) === name(old) && stillThere(old, entry)));
  }
  if (typeof before !== 'object') return true;
  return typeof after === 'object' && Object.entries(before).every(([key, old]) => stillThere(old, (after as Record<string, unknown>)[key]));
}

/** Whether the change removes something for good: text or a part of a sheet that is kept nowhere, XP or a level. */
function takesAway(existing: WorldEntity, args: Record<string, unknown>): boolean {
  const row = existing as unknown as Record<string, unknown>;
  const plain = (text: unknown) => String(text ?? '').trim().toLowerCase();
  return (
    TEXT_WITHOUT_HISTORY.some((field) => args[field] !== undefined && !plain(args[field]).includes(plain(row[field]))) ||
    SHEET_LISTS.some((field) => args[field] !== undefined && !stillThere(fromJsonText(row[field] as string | undefined, null), args[field])) ||
    (['xp', 'level', 'hpMax'] as const).some((field) => args[field] !== undefined && Number(args[field]) < (existing[field] ?? 0))
  );
}

/** Whether the change gives a character more than one gift may hold. */
function givesTooMuch(existing: WorldEntity, args: Record<string, unknown>): boolean {
  return (
    Number(args.xp ?? 0) - (existing.xp ?? 0) > DRIVER_XP_GRANT_MAX ||
    Number(args.hpMax ?? 0) > Math.max(DRIVER_HP_MAX_LIMIT, existing.hpMax ?? 0)
  );
}

/**
 * Whether the AI may make this change to a quest, NPC, place, character or item without a DM. Not when
 * players cannot see the entity, when the change shows or hides it, or when it takes something away
 * that nothing keeps, such as a secret that the AI cannot read or the story on a character sheet: that
 * would be deleting it. Pictures and owners are a person's choice as well: an address can point at a
 * hidden handout, and an owner may edit the character.
 */
export function mayChangeWorldAlone(existing: WorldEntity | null, args: Record<string, unknown>): boolean {
  const changes = (field: 'portraitUrl' | 'ownerUserId') =>
    args[field] !== undefined && (args[field] ?? null) !== (existing?.[field] ?? null);
  if (changes('portraitUrl') || changes('ownerUserId')) return false;
  if (!existing) return true;
  const hides = args.hidden === true || args.status === 'unexplored';
  const replacesSecret = args.dmSecret !== undefined && existing.dmSecret !== '' && args.dmSecret !== existing.dmSecret;
  return !existing.hidden && !hides && !replacesSecret && !takesAway(existing, args) && !givesTooMuch(existing, args);
}

/**
 * Whether a change can give a creature its action, a limited use or a spell slot back (#2275).
 * Removing the creature whose turn it is starts the next turn.
 */
export function mayRestoreActions(tool: string, args: Record<string, unknown>): boolean {
  if (tool === 'update_combatant') return 'actionUses' in args || 'statblock' in args;
  return [
    'set_turn_state', 'remove_combatant', 'undo_remove_combatant', 'adjust_combatant_resource', 'adjust_spell_slots',
    'short_rest', 'long_rest', 'level_up_character',
  ].includes(tool);
}

/**
 * Per-turn confirm budget under collaborative handoff (#1051).
 *
 * The default of {@link DRIVER_CONFIRM_TOOL_ATTEMPTS_PER_TURN} exists to stop a runaway model
 * spamming confirmations at a DM who did not ask for any — three is an anomaly there. Under
 * collaborative handoff a confirmation is the EXPECTED path, and one ordinary combat turn is
 * easily four (resolve, apply, condition, next turn). Leaving the cap at three would make the
 * mode trip its own rate limit, surface tool errors, feed the stuck ladder, and march toward the
 * emergency pause at five policy violations — a mode that breaks itself the moment it is used.
 */
export const DRIVER_COLLABORATIVE_CONFIRM_ATTEMPTS_PER_TURN = 12;

/** Live-play tools whose successful commits support undo_action (#414 / #474). */
export const DRIVER_UNDOABLE_TOOLS: ReadonlySet<string> = new Set([
  'resolve_action',
  'apply_action',
  'update_character_hp',
  'set_character_conditions',
]);

/**
 * Explicit per-profile overrides for live-play and consequential tools (#474).
 * Omitted tools fall through to the default rules in {@link resolveDriverToolPolicy}.
 */
const PROFILE_TOOL_OVERRIDES: Readonly<
  Record<DriverSessionProfile, Partial<Record<string, DriverToolPolicyClass>>>
> = {
  prep: {
    remove_combatant: 'auto',
    end_encounter: 'deny',
    begin_encounter: 'confirm',
    award_xp: 'confirm',
    apply_encounter_aftermath_xp: 'confirm',
    transfer_encounter_aftermath_loot: 'confirm',
    update_encounter_aftermath_quest: 'confirm',
    update_encounter_aftermath_beat: 'confirm',
    add_encounter_aftermath_timeline_event: 'confirm',
    level_up_character: 'confirm',
    add_note: 'auto',
    adjust_treasury: 'confirm',
    add_inventory_item: 'confirm',
    update_inventory_item: 'confirm',
  },
  live: {
    remove_combatant: 'confirm',
    end_encounter: 'confirm',
    begin_encounter: 'confirm',
    award_xp: 'confirm',
    apply_encounter_aftermath_xp: 'confirm',
    transfer_encounter_aftermath_loot: 'confirm',
    update_encounter_aftermath_quest: 'confirm',
    update_encounter_aftermath_beat: 'confirm',
    add_encounter_aftermath_timeline_event: 'confirm',
    level_up_character: 'confirm',
    add_note: 'auto',
    adjust_treasury: 'confirm',
    add_inventory_item: 'confirm',
    update_inventory_item: 'confirm',
  },
  aftermath: {
    remove_combatant: 'deny',
    end_encounter: 'deny',
    begin_encounter: 'confirm',
    award_xp: 'auto',
    apply_encounter_aftermath_xp: 'auto',
    transfer_encounter_aftermath_loot: 'auto',
    update_encounter_aftermath_quest: 'auto',
    update_encounter_aftermath_beat: 'auto',
    add_encounter_aftermath_timeline_event: 'auto',
    level_up_character: 'confirm',
    add_note: 'auto',
    adjust_treasury: 'auto',
    add_inventory_item: 'auto',
    update_inventory_item: 'auto',
  },
  // #1495 — neutral steady state: no encounter running, prepping, or recently ended. This is
  // where a campaign spends most of its time (exploration, downtime, social scenes, session
  // zero), so the economy tools go back to `confirm` here exactly as they do in `prep`/`live` —
  // `aftermath`'s `auto` grants are a narrow post-combat exception, not the default.
  downtime: {
    remove_combatant: 'deny',
    end_encounter: 'deny',
    begin_encounter: 'confirm',
    award_xp: 'confirm',
    apply_encounter_aftermath_xp: 'confirm',
    transfer_encounter_aftermath_loot: 'confirm',
    update_encounter_aftermath_quest: 'confirm',
    update_encounter_aftermath_beat: 'confirm',
    add_encounter_aftermath_timeline_event: 'confirm',
    level_up_character: 'confirm',
    add_note: 'auto',
    adjust_treasury: 'confirm',
    add_inventory_item: 'confirm',
    update_inventory_item: 'confirm',
  },
};

/**
 * Whether an encounter's `endedAt` timestamp still falls within the aftermath recency window
 * (#1495). `null`/`undefined`/unparseable timestamps, and timestamps in the future (clock
 * skew or bad data), are never "recent" — fail closed toward the neutral `downtime` profile
 * rather than toward the auto-executing `aftermath` one.
 */
export function isWithinAftermathWindow(endedAt: string | null | undefined, now: number = Date.now()): boolean {
  if (!endedAt) return false;
  const endedMs = Date.parse(endedAt);
  if (Number.isNaN(endedMs)) return false;
  const age = now - endedMs;
  return age >= 0 && age <= DRIVER_AFTERMATH_WINDOW_MS;
}

/**
 * Resolve the session profile from encounter presence (#474 / #1495).
 *
 * `aftermath` requires a RECENTLY-ended encounter (see {@link DriverSessionProfileInput.hasRecentlyEndedEncounter}
 * and {@link isWithinAftermathWindow}) — never campaign history. Once nothing is running,
 * preparing, or recently ended, the profile explicitly steps down to the neutral `downtime`,
 * not back to `prep`: `prep` implies a fight is being readied, which is not what "the party is
 * exploring three sessions after their last fight" means.
 */
export function resolveDriverSessionProfile(input: DriverSessionProfileInput): DriverSessionProfile {
  if (input.hasRunningEncounter) return 'live';
  if (input.hasPreparingEncounter) return 'prep';
  if (input.hasRecentlyEndedEncounter) return 'aftermath';
  return 'downtime';
}

/** Whether a tool name matches a forbidden prefix (hard deletes). */
export function isDriverForbiddenToolName(name: string): boolean {
  return DRIVER_FORBIDDEN_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Campaign-scoped tool policy for the autonomous driver seat (#474).
 * Default-deny for mutating direct writes; proposal-capable canon tools always propose;
 * destructive / irreversible live-play tools require DM confirmation in the active profile, except
 * that the AI may start or end some fights alone (#2311), and, while it runs the game alone, changes
 * the world and gives rewards itself ({@link DRIVER_ALONE_TOOLS}).
 */
export function resolveDriverToolPolicy(ctx: DriverToolPolicyContext): DriverToolPolicyDecision {
  const decision = resolveSoloToolPolicy(ctx);
  // Co-DM mode only ever tightens: what would run by itself waits, in every session profile. What
  // is refused, proposed or already waiting stays that way.
  if (ctx.collaborative && ctx.tool.mutating && decision.policy === 'auto' && !DRIVER_CO_DM_SAFE_TOOLS.has(ctx.tool.name)) {
    return { ...decision, policy: 'confirm', reason: `${ctx.tool.name} changes the game, so a DM approves it first.` };
  }
  return decision;
}

/** The policy when nobody approves the AI's changes, by session profile. */
function resolveSoloToolPolicy(ctx: DriverToolPolicyContext): DriverToolPolicyDecision {
  const { tool, profile, onLivePlayAllowList } = ctx;
  const undoable = DRIVER_UNDOABLE_TOOLS.has(tool.name);

  if (isDriverForbiddenToolName(tool.name)) {
    return { policy: 'deny', profile, offer: false, reason: 'Hard deletes are never permitted.', undoable: false };
  }

  if (ctx.world && !ctx.collaborative && DRIVER_ALONE_TOOLS.has(tool.name)) {
    if (ctx.world === 'alone') return { policy: 'auto', profile, offer: true, undoable };
    // It takes the way to a DM that the tool has: a proposal, the list of waiting changes, or none.
    const policy = tool.proposalCapable ? 'propose' : onLivePlayAllowList ? 'confirm' : 'deny';
    return { policy, profile, offer: true, reason: WORLD_ASK_DM_REASON, undoable };
  }

  const override = PROFILE_TOOL_OVERRIDES[profile][tool.name];
  // #2311: the table asks a DM about every fight. The AI may start or end one alone if players can
  // see it or the AI created it, but only in a profile that offers the tool at all.
  if (override === 'confirm' && ctx.fight && DRIVER_FIGHT_TOOLS.has(tool.name)) {
    return ctx.fight === 'alone'
      ? { policy: 'auto', profile, offer: true, undoable }
      : { policy: 'confirm', profile, offer: true, reason: HIDDEN_FIGHT_REASON, undoable };
  }
  if (override) {
    return {
      policy: override,
      profile,
      offer: override !== 'deny',
      reason: policyReason(override, tool.name, profile),
      undoable,
    };
  }

  if (!tool.mutating) {
    return { policy: 'auto', profile, offer: true, undoable: false };
  }

  if (tool.proposalCapable) {
    return { policy: 'propose', profile, offer: true, reason: 'Canon writes are submitted as proposals.', undoable: false };
  }

  if (onLivePlayAllowList) {
    return { policy: 'auto', profile, offer: true, undoable };
  }

  return {
    policy: 'deny',
    profile,
    offer: false,
    reason: 'Not on the live-play allow-list.',
    undoable: false,
  };
}

const HIDDEN_FIGHT_REASON =
  'Players cannot see this fight, and it is not yours to show, so a DM decides. It has NOT happened yet. ' +
  'You may tell the players: "The DM has to approve the next step." Do not name the fight, describe it or say who is in it.';

const WORLD_ASK_DM_REASON =
  'A DM decides about this, because it is hidden from the players, takes something away or gives too much. ' +
  'It has NOT happened. Do not tell the players about it.';

function policyReason(policy: DriverToolPolicyClass, tool: string, profile: DriverSessionProfile): string | undefined {
  if (policy === 'confirm') return `${tool} requires DM confirmation during ${profile} play.`;
  if (policy === 'deny') return `${tool} is not permitted during ${profile} play.`;
  return undefined;
}

/** Per-turn counters reset at the start of each driver turn (#474). */
export interface DriverTurnPolicyCounters {
  generateMapCallsThisTurn?: number;
  confirmToolAttemptsThisTurn?: number;
  policyViolationsThisTurn?: number;
}

/** Reset per-turn policy counters at turn start. */
export function resetDriverTurnPolicyCounters(session: DriverTurnPolicyCounters): void {
  session.generateMapCallsThisTurn = 0;
  session.confirmToolAttemptsThisTurn = 0;
  session.policyViolationsThisTurn = 0;
}

export function noteDriverPolicyViolation(session: DriverTurnPolicyCounters): number {
  const next = (session.policyViolationsThisTurn ?? 0) + 1;
  session.policyViolationsThisTurn = next;
  return next;
}

export function noteDriverConfirmToolAttempt(session: DriverTurnPolicyCounters): number {
  const next = (session.confirmToolAttemptsThisTurn ?? 0) + 1;
  session.confirmToolAttemptsThisTurn = next;
  return next;
}

export type DriverPolicyRateLimitResult =
  | { ok: true }
  | { ok: false; code: string; message: string; emergencyPause: boolean };

/**
 * Rate-limit confirm-policy attempts and aggregate policy violations per turn (#474 / #1051).
 *
 * `collaborative` raises only the CONFIRM cap. The policy-violation ceiling that triggers the
 * emergency pause is untouched on purpose: a model attempting denied tools is misbehaving in
 * every mode, and collaborative handoff is a statement about who decides mechanics, not a
 * relaxation of what the seat may attempt.
 */
export function checkDriverPolicyRateLimits(
  session: DriverTurnPolicyCounters,
  opts?: { collaborative?: boolean },
): DriverPolicyRateLimitResult {
  const violations = session.policyViolationsThisTurn ?? 0;
  if (violations >= DRIVER_POLICY_VIOLATIONS_BEFORE_EMERGENCY_PAUSE) {
    return {
      ok: false,
      code: 'emergency_pause',
      message: `Driver emergency pause: ${violations} policy violations this turn.`,
      emergencyPause: true,
    };
  }
  const confirmCap = opts?.collaborative
    ? DRIVER_COLLABORATIVE_CONFIRM_ATTEMPTS_PER_TURN
    : DRIVER_CONFIRM_TOOL_ATTEMPTS_PER_TURN;
  const confirmAttempts = session.confirmToolAttemptsThisTurn ?? 0;
  if (confirmAttempts >= confirmCap) {
    return {
      ok: false,
      code: 'confirm_tool_rate_limit',
      message:
        `The driver may start or end fights and ask for a DM's confirmation at most ${confirmCap} times per turn.` +
        (opts?.collaborative ? ' This call was not queued and will not happen. Finish your turn without it.' : ''),
      emergencyPause: false,
    };
  }
  return { ok: true };
}
