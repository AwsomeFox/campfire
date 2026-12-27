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
  /** Whether the tool is on the explicit live-play allow-list. Only read in co-DM mode. */
  onLivePlayAllowList: boolean;
  /**
   * Co-DM mode, stored as the "collaborative" flag (#1051): the AI runs the game and a person
   * approves. Every change waits for a DM unless it is in {@link DRIVER_CO_DM_SAFE_TOOLS}. Without it
   * the AI runs the game alone, and {@link DRIVER_ALONE_TOOLS} decides.
   */
  collaborative?: boolean;
  /**
   * Who decides about this call, as far as that depends on what it changes: for a tool in
   * `DRIVER_ALONE_TOOLS.depends`, and in both modes for {@link DRIVER_FIGHT_TOOLS} (#2311). Left out
   * when nobody looked; then a DM decides.
   */
  decides?: 'ai' | 'dm';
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
/** The most hit points of any kind that the AI may give a character without a DM. */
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
/** Max confirm-policy tool calls queued or attempted per driver turn (#474). Other calls still run. */
export const DRIVER_CONFIRM_TOOL_ATTEMPTS_PER_TURN = 3;
/** How often the AI may start or end a fight without a DM in one turn, so it cannot do that in a loop (#2311). */
export const DRIVER_FIGHT_STEPS_PER_TURN = 3;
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

/** Gifts of money and items. A refused one is a mistake of the AI and does not count toward the emergency pause. */
export const DRIVER_ECONOMY_TOOLS: ReadonlySet<string> = new Set(['adjust_treasury', 'add_inventory_item', 'update_inventory_item']);

/** Changes of turn: a result rolled while one of these waits may be meant for the turn after it (#2275). */
export const DRIVER_TURN_CHANGE_TOOLS: ReadonlySet<string> = new Set(['begin_encounter', 'next_turn', 'end_turn', 'undo_turn']);

/** Starting and ending a fight: the AI may do this without a DM, depending on the fight (#2311). */
export const DRIVER_FIGHT_TOOLS: ReadonlySet<string> = new Set(['begin_encounter', 'end_encounter']);

/**
 * What becomes of every tool that writes while the AI runs the game alone (#2512). This is the only
 * table for that mode: it holds at any time, during a fight or not, and a tool that is not in it is
 * refused.
 */
export const DRIVER_ALONE_TOOLS = {
  /** At once. */
  runs: [
    'roll_dice', 'roll_action_dice', 'roll_check', 'saving_throw', 'roll_creature_check', 'request_check', 'resolve_check_request',
    'generate_ai_map', 'refine_ai_map', 'create_encounter', 'commit_encounter',
    'update_character_hp', 'set_character_conditions', 'adjust_spell_slots', 'long_rest', 'short_rest',
    'whisper_to_player', 'add_note', 'add_session_recap',
  ],
  /** At once or for a DM: `AiDriverService.whoDecides` looks at what the call changes. */
  depends: [
    // The world and rewards.
    'create_quest', 'update_quest', 'set_quest_status', 'add_objective', 'update_objective', 'check_objective',
    'upsert_npc', 'set_npc_disposition', 'set_faction_reputation', 'upsert_location', 'set_location_discovery',
    'upsert_character', 'level_up_character', 'award_xp', 'adjust_treasury', 'add_inventory_item', 'update_inventory_item',
    'apply_encounter_aftermath_xp', 'transfer_encounter_aftermath_loot', 'update_encounter_aftermath_quest',
    // A fight.
    'begin_encounter', 'end_encounter', 'roll_initiative', 'roll_combatant_initiative', 'next_turn', 'end_turn', 'undo_turn',
    'set_turn_state', 'set_escalation_die', 'add_combatant', 'update_combatant', 'undo_remove_combatant',
    'adjust_combatant_resource', 'roll_death_save', 'resolve_action', 'apply_action', 'undo_action',
    'update_encounter', 'generate_map', 'reveal_map_region', 'declare_aoe_template', 'remove_aoe_template',
  ],
  /** Always for a DM: as a proposal if the tool can make one, otherwise in the list of waiting changes. */
  waits: [
    'remove_combatant', 'update_encounter_aftermath_beat', 'add_encounter_aftermath_timeline_event',
    'update_session', 'create_campaign_homebrew', 'update_campaign_homebrew',
  ],
} as const;

/** The verdict of {@link DRIVER_ALONE_TOOLS} about a tool. */
export function aloneVerdict(tool: string): keyof typeof DRIVER_ALONE_TOOLS | undefined {
  return (['runs', 'depends', 'waits'] as const).find((verdict) => (DRIVER_ALONE_TOOLS[verdict] as readonly string[]).includes(tool));
}

/**
 * What ordinary play changes on a creature in a fight. Anything else, such as its name, its statblock,
 * whether players see that, or which player it belongs to, waits for a DM while the AI runs the game alone.
 */
export const DRIVER_COMBATANT_PLAY_FIELDS: ReadonlySet<string> = new Set([
  'encounterId', 'combatantId', 'expectedUpdatedAt', 'expectedStatblock', 'idempotencyKey', 'actorId',
  'hpDelta', 'hpSet', 'hpTemp', 'damageType', 'damageDice', 'saveOutcome', 'isCrit',
  'spDelta', 'spSet', 'rpDelta', 'rpSet', 'deathSaveSuccesses', 'deathSaveFailures', 'deathState', 'actionUses',
  'addConditions', 'removeConditions', 'addConditionInstance', 'removeConditionInstanceId', 'updateConditionInstance', 'conditionInstances',
  'initiative', 'tokenX', 'tokenY', 'tokenSize',
]);

/** What {@link mayChangeWorldAlone} looks at in a quest, NPC, place or character that exists. */
export interface WorldEntity {
  hidden: boolean;
  dmSecret: string;
  portraitUrl?: string | null;
  ownerUserId?: string | null;
  status?: string;
  xp?: number;
  level?: number;
  hpMax?: number;
  hpCurrent?: number;
  hpTemp?: number;
  spMax?: number;
  rpMax?: number;
  ac?: number | null;
  eac?: number | null;
  kac?: number | null;
  speed?: number | null;
  /** The AI made it, and nobody else has changed it since. */
  itsOwn?: boolean;
}

/** Text of a quest, NPC, place, character or item that no history keeps. The history has the body. */
const TEXT_WITHOUT_HISTORY = ['name', 'title', 'reward', 'role', 'kind', 'species', 'className', 'background', 'notes'] as const;
/** What an update of a character sheet replaces as a whole. The row holds it as JSON. */
const SHEET_LISTS = [
  'actions', 'skills', 'weaponProficiencies', 'saveProficiencies', 'saveRanks', 'resistances', 'vulnerabilities', 'immunities',
  'spellSlots', 'resources', 'stats',
] as const;
/** Numbers on a character sheet that a DM decides about when they get lower. */
const SHEET_NUMBERS = ['xp', 'level', 'hpMax', 'spMax', 'rpMax', 'ac', 'eac', 'kac', 'speed'] as const;
/** What a character that is played may become. Such a character joins no new fight. */
const NOT_PLAYED: readonly unknown[] = ['draft', 'dead', 'retired', 'inactive'];
const plain = (text: unknown) => String(text ?? '').trim().toLowerCase();
const isEmpty = (value: unknown) => value === undefined || value === null || value === '' || value === 'untrained';

/**
 * Whether everything that `before` holds is still there in `after`. It may have another value, except
 * for notes and for a lower number. `used` counts what was spent, so that one may go down.
 */
function stillThere(before: unknown, after: unknown): boolean {
  if (isEmpty(before)) return true;
  if (isEmpty(after)) return false;
  if (Array.isArray(before)) {
    const name = (entry: unknown) => (entry as { name?: unknown } | null)?.name ?? entry;
    const left: unknown[] = Array.isArray(after) ? [...after] : [];
    // Each entry of `after` counts once, because two attacks may have the same name.
    return before.every((old) => {
      const at = left.findIndex((entry) => name(entry) === name(old) && stillThere(old, entry));
      return at >= 0 && left.splice(at, 1).length === 1;
    });
  }
  if (typeof before === 'number') return Number(after) >= before;
  if (typeof before !== 'object') return true;
  const now = after as Record<string, unknown>;
  return (
    typeof after === 'object' &&
    Object.entries(before as object).every(([key, old]) =>
      key === 'used' || (key === 'notes' ? plain(now[key]).includes(plain(old)) : stillThere(old, now[key])),
    )
  );
}

/** Whether the change removes something for good: a text, a link or a part of a sheet that is kept nowhere, or a player's character from play. */
function takesAway(existing: WorldEntity, args: Record<string, unknown>): boolean {
  const row = existing as unknown as Record<string, unknown>;
  return (
    Object.keys(args).some((field) => field !== 'body' && (args[field] === null || args[field] === '') && !isEmpty(row[field])) ||
    TEXT_WITHOUT_HISTORY.some((field) => args[field] !== undefined && !plain(args[field]).includes(plain(row[field]))) ||
    SHEET_LISTS.some((field) => args[field] !== undefined && !stillThere(fromJsonText(row[field] as string | undefined, null), args[field])) ||
    // A sheet that says the character is dead takes it out of play as well. In a fight the tools of the fight do that.
    (existing.status === 'active' && (NOT_PLAYED.includes(args.status) || args.deathState === 'dead')) ||
    SHEET_NUMBERS.some((field) => args[field] !== undefined && Number(args[field]) < (existing[field] ?? 0))
  );
}

/** Whether the change gives a character more than one gift may hold. */
function givesTooMuch(existing: WorldEntity | null, args: Record<string, unknown>): boolean {
  return (
    Number(args.xp ?? 0) - (existing?.xp ?? 0) > DRIVER_XP_GRANT_MAX ||
    (['hpMax', 'hpCurrent', 'hpTemp', 'spMax', 'rpMax'] as const).some((field) => Number(args[field] ?? 0) > Math.max(DRIVER_HP_MAX_LIMIT, existing?.[field] ?? 0))
  );
}

/**
 * Whether the AI may make this change to a quest, NPC, place, character or item without a DM. Not when
 * a person keeps the entity hidden, when the change shows or hides it, or when it takes something away
 * that nothing keeps, such as a secret that the AI cannot read or the story on a character sheet: that
 * would be deleting it. Pictures and owners are a person's choice as well: an address can point at a
 * hidden handout, and an owner may edit the character.
 */
export function mayChangeWorldAlone(existing: WorldEntity | null, args: Record<string, unknown>): boolean {
  const changes = (field: 'portraitUrl' | 'ownerUserId') =>
    args[field] !== undefined && (args[field] ?? null) !== (existing?.[field] ?? null);
  if (changes('portraitUrl') || changes('ownerUserId')) return false;
  if (givesTooMuch(existing, args)) return false;
  if (!existing) return true;
  const shows = existing.hidden && (args.hidden === false || args.status === 'explored' || args.status === 'current');
  const hides = !existing.hidden && (args.hidden === true || args.status === 'unexplored');
  const replacesSecret = args.dmSecret !== undefined && existing.dmSecret !== '' && args.dmSecret !== existing.dmSecret;
  return (!existing.hidden || existing.itsOwn === true) && !shows && !hides && !replacesSecret && !takesAway(existing, args);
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

/** In co-DM mode these are not offered, and refused, while there is no fight that they could be about. */
const NO_FIGHT_FOR: Readonly<Record<DriverSessionProfile, readonly string[]>> = {
  prep: ['end_encounter'],
  live: [],
  aftermath: ['remove_combatant', 'end_encounter'],
  downtime: ['remove_combatant', 'end_encounter'],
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
 * Campaign-scoped tool policy for the autonomous driver seat (#474). Default-deny for tools that write;
 * hard deletes are never possible. There is one rule for each mode: while the AI runs the game alone,
 * {@link DRIVER_ALONE_TOOLS} decides (#2512). In co-DM mode every change waits for a DM, as a proposal
 * or in the list of waiting changes, except for {@link DRIVER_CO_DM_SAFE_TOOLS}.
 */
export function resolveDriverToolPolicy(ctx: DriverToolPolicyContext): DriverToolPolicyDecision {
  const { tool, profile } = ctx;
  const undoable = DRIVER_UNDOABLE_TOOLS.has(tool.name);
  const decide = (policy: DriverToolPolicyClass, reason?: string): DriverToolPolicyDecision =>
    ({ policy, profile, offer: policy !== 'deny', reason, undoable: undoable && policy !== 'deny' });

  if (isDriverForbiddenToolName(tool.name)) return decide('deny', 'Hard deletes are never permitted.');
  if (!tool.mutating) return decide('auto');

  const hiddenFight = ctx.decides === 'dm' && DRIVER_FIGHT_TOOLS.has(tool.name);
  if (!ctx.collaborative) {
    const verdict = aloneVerdict(tool.name);
    if (!verdict) return decide('deny', `The AI may not use ${tool.name}.`);
    if (verdict === 'runs' || (verdict === 'depends' && ctx.decides === 'ai')) return decide('auto');
    return decide(tool.proposalCapable ? 'propose' : 'confirm', hiddenFight ? HIDDEN_FIGHT_REASON : ASK_DM_REASON);
  }

  if (NO_FIGHT_FOR[profile].includes(tool.name)) return decide('deny', `${tool.name} is not permitted during ${profile} play.`);
  if (tool.proposalCapable) return decide('propose', 'Canon writes are submitted as proposals.');
  if (!ctx.onLivePlayAllowList) return decide('deny', 'Not on the live-play allow-list.');
  if (DRIVER_CO_DM_SAFE_TOOLS.has(tool.name)) return decide('auto');
  return decide('confirm', hiddenFight ? HIDDEN_FIGHT_REASON : `${tool.name} changes the game, so a DM approves it first.`);
}

const HIDDEN_FIGHT_REASON =
  'Players cannot see this fight, and it is not yours to show, so a DM decides. It has NOT happened yet. ' +
  'You may tell the players: "The DM has to approve the next step." Do not name the fight, describe it or say who is in it.';

const ASK_DM_REASON =
  'A DM decides about this, because it is hidden from the players, takes something away, gives too much or is a DM\'s own work. ' +
  'It has NOT happened. Do not tell the players about it.';

/** Per-turn counters reset at the start of each driver turn (#474). */
export interface DriverTurnPolicyCounters {
  generateMapCallsThisTurn?: number;
  confirmToolAttemptsThisTurn?: number;
  fightStepsThisTurn?: number;
  policyViolationsThisTurn?: number;
}

/** Reset per-turn policy counters at turn start. */
export function resetDriverTurnPolicyCounters(session: DriverTurnPolicyCounters): void {
  session.generateMapCallsThisTurn = 0;
  session.confirmToolAttemptsThisTurn = 0;
  session.fightStepsThisTurn = 0;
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

export function noteDriverFightStep(session: DriverTurnPolicyCounters): void {
  session.fightStepsThisTurn = (session.fightStepsThisTurn ?? 0) + 1;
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
 *
 * `call` says what the next call does: only one that asks a DM, or one that starts or ends a fight
 * without a DM, meets its limit. The rest of the turn, such as damage and the end of the turn, goes on.
 */
export function checkDriverPolicyRateLimits(
  session: DriverTurnPolicyCounters,
  opts: { collaborative?: boolean; call: 'asks' | 'fight' | 'other' },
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
  if (opts.call === 'fight' && (session.fightStepsThisTurn ?? 0) >= DRIVER_FIGHT_STEPS_PER_TURN) {
    return {
      ok: false,
      code: 'confirm_tool_rate_limit',
      message: `You may start or end fights at most ${DRIVER_FIGHT_STEPS_PER_TURN} times per turn. This has not happened. Finish your turn without it.`,
      emergencyPause: false,
    };
  }
  const confirmCap = opts.collaborative
    ? DRIVER_COLLABORATIVE_CONFIRM_ATTEMPTS_PER_TURN
    : DRIVER_CONFIRM_TOOL_ATTEMPTS_PER_TURN;
  const confirmAttempts = session.confirmToolAttemptsThisTurn ?? 0;
  if (opts.call === 'asks' && confirmAttempts >= confirmCap) {
    return {
      ok: false,
      code: 'confirm_tool_rate_limit',
      message:
        `You may ask for a DM's confirmation at most ${confirmCap} times per turn. ` +
        'This call was not queued and will not happen. Finish your turn without it.',
      emergencyPause: false,
    };
  }
  return { ok: true };
}
