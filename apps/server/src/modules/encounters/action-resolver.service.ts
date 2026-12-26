import { createHash, randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, HttpException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import {
  deriveEquippedItemAction,
  ActionApplyPolicy,
  ActionApplyRequest,
  ActionResolution,
  ActionResolveRequest,
  ActionResolveResult,
  ActionSpec,
  ActionTargetAllow,
  ActionUndoTarget,
  ActionUndoToken,
  ARCHMAGE_ADAPTER_ID,
  DND5E_ADAPTER_ID,
  EncounterEventMetadata,
  EncounterEventPerformedBy,
  EncounterEventPhase,
  ResolvedTarget,
  Role,
  UsableAction,
  applyDamageModifiers,
  damageDefensesFromStatblock,
  resolveAttackForAdapter,
  checkProficiencyBonusForAdapter,
  classifySaveOutcome,
  combatantActionsFromStatblock,
  computeAttackModifier,
  computeSaveDc,
  creatureSaveModifier,
  saveAbilityForAdapter,
  CombatantStatblock,
  CombatantTurnState,
  ConditionInstance,
  criticalDamageRuleForAdapter,
  hasCriticalHitsForAdapter,
  expandStatblockActions,
  hasAutomaticEffect,
  hpModelForAdapter,
  isCombatantDown,
  isResolvableSpec,
  missingAbilityScore,
  normalizeStats,
  pickOutcomeBranch,
  resolverImplementsSystemMath,
  rollBranchDamage,
  ruleSystemAdapter,
  signedModifier,
  applyStarfinderDamage,
  starfinderArmorClasses,
  starfinderAttackTargetsEac,
  STARFINDER_ADAPTER_ID,
  statblockFromRuleEntry,
  // #1571 — the SAME overspend rule `CharactersService.patchSpellSlots` enforces (#1039),
  // routed through here rather than re-implemented, so the standalone spend path and the
  // apply_action path cannot drift apart on what "overspend" means.
  applySpellSlotDelta,
  // #1637 — the adapter-owned action-economy model (#413/#618): `actionEconomyForAdapter`
  // resolves the per-slot max the same way the turn workspace and `updateCombatantTurnState`
  // already do, so this resolver doesn't invent a second notion of "how many actions". The
  // legendary-action slot is the one exception the adapter model doesn't cover (it's a
  // per-MONSTER capability, not a per-system one) — `LEGENDARY_ACTION_SLOT` /
  // `LEGENDARY_ACTIONS_PER_ROUND` / `statblockSectionHasEntries` are the exact same trio
  // `updateCombatantTurnState` already uses to bound it.
  actionEconomyForAdapter,
  LEGENDARY_ACTION_SLOT,
  LEGENDARY_ACTIONS_PER_ROUND,
  statblockSectionHasEntries,
  type ActionEconomySlotKind,
  type CombatantKind,
  type MonsterHpDisplay,
  type ActionRollFn,
  type ActorAbilities,
  CharacterAction,
  equippedActionHasContent,
  type OutcomeBranch,
  type OutcomeKey,
  type PendingConcentrationCheck,
  type ResolverAdapter,
  MAX_PENDING_CONCENTRATION_CHECKS,
  type RuleSystemAdapter,
  type SpellSlotMap,
  type TargetDefenses,
  type HomebrewMechanicsProfile,
  // Issue #1921 — limited-use/recharge action pools, shared pure math (server + web read
  // the same effective-max/label rules so the two surfaces never disagree).
  type ActionUses,
  effectiveActionUsesMax,
  parseRechargeRange,
  describeActionUses,
  UsableActionUses,
} from '@campfire/schema';

import { DB, type DrizzleDb } from '../../db/db.module';
import { actionApplyChains, actionPendingResolutions, campaigns, characters, combatants, encounterEvents, encounters, inventoryItems, ruleEntries } from '../../db/schema';
import { CampaignEventsService } from '../events/campaign-events.service';
import { AuditService } from '../audit/audit.service';
import { TableSafetyService } from '../safety/table-safety.service';
import { fromJsonText, toJsonText } from '../../common/json';
import { conditionWriteSetFromInstances, conditionWriteSetFromNames, readConditionInstances, sheetConditionWriteSetFromInstances, sheetConditionWriteSetFromNames } from '../../common/conditions';
import { nowIso } from '../../common/time';
import { nextUpdatedAt } from '../../common/stale-write';
import { rollDice, rollOne, parseCompoundDiceExpr } from '../../common/dice';
import { auditActor, roleAtLeast } from '../../common/user.types';
import type { RequestUser } from '../../common/user.types';
import {
  applyCombatantHp,
  cascadeConcentrationLoss,
  concentrationCheckForDamage,
  enqueueConcentrationCheck,
  movementSlotMax,
  resetTurnStateForStart,
  showsExactHp,
  sortCombatants,
  UNKNOWN_COMBATANT_LABEL,
  type CombatantHpState,
} from './encounters.logic';
import { hiddenIdentityCombatantIds } from './hidden-identity';

type ResolvedActionEconomyCost = {
  slot: string;
  kind: ActionEconomySlotKind | 'legendary';
  max: number | null;
};

/** The limited-use pool an action draws on; `key` is null for an untracked action. */
type ActionUsesSpend = { key: string | null; max: number; label: string };

/**
 * What the server keeps for an undo: also Starfinder's Stamina and Resolve, which the token sent
 * back does not carry. Snapshots from before they were kept do not have them.
 */
type StoredUndoTarget = ActionUndoTarget & { spBefore?: number; rpBefore?: number };

/** A resolved action that is stored and not applied yet. */
interface PendingResolution {
  row: typeof actionPendingResolutions.$inferSelect;
  resolution: ActionResolution;
  /** Only for an action that is on no sheet. */
  inlineSpec?: ActionSpec;
}

/** What a player asked for and every die rolled for their looks, stored with the last one (see `playerLook`). */
interface PlayerLook {
  request: string;
  /** By target, how often the target was named before, what is rolled, sides and which die of these it is. */
  dice: Record<string, number>;
  areaDice: Array<[string, number]>;
}

function readPendingResolution(row: PendingResolution['row']): PendingResolution {
  const stored = fromJsonText<{ inlineSpec?: ActionSpec }>(row.resolutionJson, {});
  return { row, resolution: ActionResolution.parse(stored), inlineSpec: stored.inlineSpec };
}

type SyncDb = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

type TurnState = Pick<typeof encounters.$inferSelect, 'status' | 'round' | 'turnPhase' | 'currentCombatantId'>;

/** Which moments of the fight a stored result fits (#2275). */
export interface ActionResultTurn {
  /** When it was rolled. */
  rolledIn: TurnState;
  /** Rolled ahead: the round of the actor's next turn. */
  nextTurnRound: number | null;
  /** The `turnVersion` once the turn changes that waited before this roll are approved. */
  afterWaitingTurns: number | null;
}

/** A result that waits for a DM. */
export interface WaitingActionResult {
  encounterId: number;
  chainId: string;
  fits: ActionResultTurn;
}

/** What already waits for a DM when another result is to be added (#2275). */
export interface WaitingChanges {
  results: WaitingActionResult[];
  /** Applied actions that a waiting `undo_action` takes back. */
  undoneChainIds: string[];
  /** Waiting changes of turn in this fight. */
  turnChanges: number;
  /** Something waits that can give back actions, uses or spell slots in a way that is not worked out here. */
  mayRestore: boolean;
}

/** A sheet action has no durable id. Store a canonical content fingerprint with a pending
 * resolution so apply() can reject a same-named replacement after an edit or reorder. */
function actionFingerprint(action: unknown): string {
  const canonicalize = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`)
        .join(',')}}`;
    }
    return JSON.stringify(value) ?? 'undefined';
  };

  return createHash('sha256').update(canonicalize(action)).digest('hex');
}

/**
 * Structured action resolver (issue #414) — the server orchestration around the pure,
 * system-aware resolver math in @campfire/schema. It runs the "Use flow": pick an action
 * (from the actor's sheet or an inline/ad-hoc spec), pick legal targets, roll the attack or
 * request saves with the correct modifiers, compare against AC / DC, classify the outcome,
 * PREVIEW the per-target consequences, and — under the campaign policy — apply damage /
 * healing / temp HP / conditions / resource cost ATOMICALLY, writing structured combat-log
 * events and returning an undo token that reverses the whole apply.
 *
 * Authorization: a player may resolve (and, under an automatic policy, apply) their OWN PC's
 * action against any legal target — including a monster, so a player can finish an attack
 * end-to-end. A monster/NPC-controlled action is DM-authorized. When the campaign requires DM
 * turn confirmation (or DM-only turn control), a player's resolve becomes a DECLARATION the DM
 * applies (player-declares / dm-confirmed) rather than an automatic commit.
 *
 * Player-safe vs DM-only text is separated on every {@link ResolvedTarget} so the monster-HP
 * redaction (issue #43) is preserved: the AC/DC and roll internals live in `dmText`, while the
 * player-facing line never leaks a monster's numbers.
 */
@Injectable()
export class ActionResolverService {
  constructor(
    @Inject(DB) private readonly db: DrizzleDb,
    private readonly events: CampaignEventsService,
    private readonly audit: AuditService,
    /** #599 — optional and last; several specs construct this service positionally. */
    @Optional() private readonly safety?: TableSafetyService,
  ) {}

  // -------------------------------------------------------------------------
  // Reads / helpers
  // -------------------------------------------------------------------------

  private encounterRowOrThrow(encounterId: number): typeof encounters.$inferSelect {
    const row = this.db.select().from(encounters).where(eq(encounters.id, encounterId)).get();
    if (!row) throw new NotFoundException(`Encounter ${encounterId} not found`);
    return row;
  }

  private combatantRowOrThrow(encounterId: number, combatantId: number): typeof combatants.$inferSelect {
    const row = this.db
      .select()
      .from(combatants)
      .where(and(eq(combatants.id, combatantId), eq(combatants.encounterId, encounterId)))
      .get();
    if (!row) throw new NotFoundException(`Combatant ${combatantId} not found in encounter ${encounterId}`);
    return row;
  }

  /** Enforce spec.targets.allow server-side so clients/MCP cannot bypass the UI picker. */
  private assertTargetAllowed(
    allow: ActionTargetAllow,
    actor: typeof combatants.$inferSelect,
    target: typeof combatants.$inferSelect,
    actionName: string,
  ): void {
    if (allow === 'self') {
      if (target.id !== actor.id) {
        throw new BadRequestException(`"${actionName}" may only target the actor.`);
      }
      return;
    }
    if (target.id === actor.id) {
      throw new BadRequestException(`"${actionName}" cannot target the actor.`);
    }
    if (allow === 'enemy' && !this.isEnemyTarget(actor, target)) {
      throw new BadRequestException(`"${actionName}" may only target enemies.`);
    }
    if (allow === 'ally' && !this.isAllyTarget(actor, target)) {
      throw new BadRequestException(`"${actionName}" may only target allies.`);
    }
  }

  private isEnemyTarget(actor: typeof combatants.$inferSelect, target: typeof combatants.$inferSelect): boolean {
    return actor.kind === 'character'
      ? target.kind === 'monster' || target.kind === 'npc'
      : target.kind === 'character';
  }

  private isAllyTarget(actor: typeof combatants.$inferSelect, target: typeof combatants.$inferSelect): boolean {
    return actor.kind === 'character'
      ? target.kind === 'character'
      : target.kind === 'monster' || target.kind === 'npc';
  }

  private adapterForCampaign(campaignId: number): RuleSystemAdapter {
    const c = this.db
      .select({ ruleSystem: campaigns.ruleSystem, customMechanicsProfile: campaigns.customMechanicsProfile })
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .get();
    return ruleSystemAdapter(c?.ruleSystem ?? '', fromJsonText<HomebrewMechanicsProfile | null>(c?.customMechanicsProfile, null));
  }

  /**
   * Proficiency bonus for a character under this adapter (issue #1599). The rule decision now
   * lives on the adapter itself — {@link checkProficiencyBonusForAdapter} asks
   * `adapter.checkProficiencyBonus` when the system declared one (5e's own level curve, PF2e's
   * trained-floor rank bonus — see each adapter's declaration in index.ts) and falls back to 0
   * for every adapter that has not (OSR, Open Legend, and any unaudited system), never silent
   * 5e math on a table that isn't 5e. This resolver no longer asks "which system is this"
   * itself for proficiency, matching the shape #1598 established for the attack roll.
   */
  private proficiencyBonus(adapter: RuleSystemAdapter, level: number): number {
    return checkProficiencyBonusForAdapter(adapter, level);
  }

  private isFearPreventingEscalation(row: typeof combatants.$inferSelect): boolean {
    return fromJsonText<string[]>(row.conditions, []).some((c) => c.trim().toLowerCase() === 'fear');
  }

  private linkedCharacter(row: typeof combatants.$inferSelect): typeof characters.$inferSelect | null {
    if (row.characterId === null) return null;
    return this.db.select().from(characters).where(eq(characters.id, row.characterId)).get() ?? null;
  }

  /** The statblock `dataJson` for a monster/NPC combatant with a linked rule entry (else null). */
  private statblockData(row: Pick<typeof combatants.$inferSelect, 'encounterId' | 'ruleEntryId'>): Record<string, unknown> | null {
    if (row.ruleEntryId === null) return null;
    const encounter = this.db.select({ campaignId: encounters.campaignId }).from(encounters).where(eq(encounters.id, row.encounterId)).get();
    const entry = this.db.select({ dataJson: ruleEntries.dataJson }).from(ruleEntries).where(and(eq(ruleEntries.id, row.ruleEntryId), encounter ? or(isNull(ruleEntries.campaignId), eq(ruleEntries.campaignId, encounter.campaignId)) : isNull(ruleEntries.campaignId))).get();
    return entry ? fromJsonText<Record<string, unknown>>(entry.dataJson, {}) : null;
  }

  /**
   * Resolve one authored cost key to the slot that the turn workspace actually accounts for.
   *
   * `max === null` means "not a slot this resolver can bound" — a `cost.slot` key the adapter's
   * own {@link actionEconomyForAdapter} model doesn't declare, and that isn't the legendary slot
   * either. Refusing to invent a cap for an unrecognised key follows the same "refuse rather than
   * guess" rule this resolver already applies elsewhere.
   *
   * For the movement slot specifically, `max` is routed through {@link movementSlotMax} with
   * `actor.speed` (the combatant's own add-time speed snapshot) rather than the adapter's flat
   * constant unconditionally — issue #1910 round 5 review: `getTurnWorkspace` already showed a
   * per-combatant movement number, but this spend/guard path still bounded every movement cost
   * by the adapter default regardless of that snapshot, so a fast PC was told a higher number
   * than the guard would honor and a slow PC was allowed more than their own sheet said. `actor`
   * is always a full `combatants` row (fetched via `tx.select().from(combatants)` at every call
   * site), so its `speed` column is already in hand here — no extra lookup needed.
   */
  private resolveActionEconomyCost(actor: typeof combatants.$inferSelect, adapter: RuleSystemAdapter, slot: string): ResolvedActionEconomyCost {
    if (slot === LEGENDARY_ACTION_SLOT) {
      if (this.inlineStatblockHasLegendaryAction(actor)) {
        return { slot: LEGENDARY_ACTION_SLOT, kind: 'legendary', max: LEGENDARY_ACTIONS_PER_ROUND };
      }
      const data = this.statblockData(actor);
      if (!data) return { slot: LEGENDARY_ACTION_SLOT, kind: 'legendary', max: 0 };
      const mapped = adapter.mapStatblock(data);
      return {
        slot: LEGENDARY_ACTION_SLOT,
        kind: 'legendary',
        max: statblockSectionHasEntries(mapped.legendaryActions) ? LEGENDARY_ACTIONS_PER_ROUND : 0,
      };
    }

    const model = actionEconomyForAdapter(adapter);
    const declared =
      model.slots.find((s) => s.key === slot) ??
      // Generated/default structured actions historically say "action"; PF2e's declared pool
      // is keyed "actions", so map the generic default to the adapter's primary action slot.
      (slot === 'action' ? model.slots.find((s) => s.kind === 'action') : undefined);
    return declared
      ? { slot: declared.key, kind: declared.kind, max: movementSlotMax(declared.kind, declared.max, actor.speed) }
      : { slot, kind: 'resource', max: null };
  }

  private inlineStatblockHasLegendaryAction(actor: typeof combatants.$inferSelect): boolean {
    const inline = this.inlineStatblock(actor);
    return inline?.actions.some((action) => action.kind?.toLowerCase() === LEGENDARY_ACTION_SLOT || action.spec?.cost.slot === LEGENDARY_ACTION_SLOT) ?? false;
  }

  private turnStateUsageForCost(turnState: CombatantTurnState, cost: ResolvedActionEconomyCost): number {
    return cost.kind === 'movement' ? turnState.movementUsedFt : turnState.used[cost.slot] ?? 0;
  }

  private spendActionEconomyCost(turnState: CombatantTurnState, cost: ResolvedActionEconomyCost, count: number): void {
    if (cost.kind === 'movement') {
      turnState.movementUsedFt += count;
      return;
    }
    turnState.used[cost.slot] = (turnState.used[cost.slot] ?? 0) + count;
  }

  private refundActionEconomyCost(turnState: CombatantTurnState, cost: ResolvedActionEconomyCost, count: number): void {
    if (cost.kind === 'movement') {
      turnState.movementUsedFt = Math.max(0, turnState.movementUsedFt - count);
      return;
    }
    turnState.used[cost.slot] = Math.max(0, (turnState.used[cost.slot] ?? 0) - count);
  }

  /**
   * A target's AC / primary-defence number, or null when unknown (caller must not invent one).
   *
   * Precedence (issue #2228): the linked character's sheet, then the combatant's own statblock,
   * then its compendium entry. `null` at one level means "not stated" and falls to the next.
   *
   * Starfinder's primary defence is KAC, which the sheet and the combatant row hold in their
   * own column. The row's copy starts as a snapshot of the compendium value, so it only counts
   * as the creature's own once it differs from that.
   */
  private targetDefenseValue(row: typeof combatants.$inferSelect, adapter: RuleSystemAdapter): number | null {
    const usesKac = adapter.id === STARFINDER_ADAPTER_ID;
    const character = this.linkedCharacter(row);
    const sheet = (usesKac ? character?.kac : null) ?? character?.ac ?? null;
    if (sheet !== null) return sheet;
    const data = this.statblockData(row);
    const mapped = data ? adapter.mapStatblock(data).armorClass : null;
    // Number(null) and Number('') are 0, which would read "unknown" as armor class 0.
    const parsed = mapped == null || mapped === '' ? NaN : Number(mapped);
    const compendium = Number.isFinite(parsed) ? parsed : null;
    const ownKac = usesKac && row.kac !== compendium ? row.kac : null;
    return ownKac ?? this.inlineStatblock(row)?.ac ?? compendium;
  }

  /** A Starfinder target's energy armor class, in the same order of sources as {@link targetDefenseValue}. */
  private targetEac(row: typeof combatants.$inferSelect): number | null {
    const data = this.statblockData(row);
    return this.linkedCharacter(row)?.eac ?? row.eac ?? (data ? starfinderArmorClasses(data).eac : null);
  }

  /**
   * Damage-type defences for a target (issue #2156). Precedence is PER-CATEGORY, non-empty
   * wins: a linked character's own authored `resistances` overrides the same row's
   * statblock-derived resistances only when the character actually authored at least one
   * entry there, and likewise independently for `vulnerabilities`/`immunities` — an empty
   * authored array falls through to whatever the statblock branch derives for that one
   * category, rather than the whole triple being replaced together.
   *
   * This is NOT "character link wins outright" (that was this method's first version, and it
   * was wrong): `Character.resistances`/etc. default to `[]`, and the schema has no way to
   * distinguish "authored an explicitly empty override" from "never touched this field" — so
   * treating an empty authored array as a real override discarded statblock mitigation a
   * combatant had before a character was ever linked to it. Concretely, this broke
   * `encounter-turn-workspace.spec.ts`'s "queues only post-mitigation direct typed damage"
   * (issue #606): a character-kind combatant with a `ruleEntryId` ALSO set (a shape the
   * schema permits — see the doc on `linkedCharacter`'s AC-precedence sibling
   * `targetDefenseValue` above) carried a statblock fire resistance the character had never
   * authored anything about, and "outright" silently dropped it. Per-category fixes that
   * without reintroducing a union: authoring ONE category (say, a player adds a resistance)
   * still doesn't wipe out statblock mitigation in the other two, and a character can still
   * fully override a category the statblock also claims by authoring a non-empty array for
   * it — merging within one category (character AND statblock resistances combined) is what
   * stays rejected, for the same "cannot represent removal" reason a straight union was
   * rejected everywhere else in this file.
   *
   * A character's authored entries carry no vocabulary filtering when they DO apply (a
   * character is typed directly, not parsed from statblock prose), unlike
   * `damageDefensesFromStatblock`'s best-effort parse — but the statblock fallback below still
   * needs `damageTypes`/`categories` (PF2e's #2177 category expansion, e.g. "physical" ->
   * ["bludgeoning", "piercing", "slashing"]) for whichever categories the character left empty.
   */
  private targetDefenses(
    row: typeof combatants.$inferSelect,
    damageTypes?: readonly string[],
    categories?: Readonly<Record<string, readonly string[]>>,
  ): TargetDefenses {
    const character = this.linkedCharacter(row);
    const data = this.statblockData(row);
    const statblock = damageDefensesFromStatblock(data, damageTypes?.length ? damageTypes : undefined, categories);
    if (!character) return statblock;
    const resistances = fromJsonText<string[]>(character.resistances, []);
    const vulnerabilities = fromJsonText<string[]>(character.vulnerabilities, []);
    const immunities = fromJsonText<string[]>(character.immunities, []);
    return {
      resistances: resistances.length ? resistances : statblock.resistances,
      vulnerabilities: vulnerabilities.length ? vulnerabilities : statblock.vulnerabilities,
      immunities: immunities.length ? immunities : statblock.immunities,
    };
  }

  /** What a target adds to a save or an ability check (character: mod, plus prof on a save only; creature: see creatureModifier). */
  private targetSaveModifier(row: typeof combatants.$inferSelect, ability: string, adapter: RuleSystemAdapter, mode: 'save' | 'check'): number {
    const character = this.linkedCharacter(row);
    if (character) {
      const stats = normalizeStats(fromJsonText<Record<string, number>>(character.stats, {}));
      // A sheet stores abilities, also as its save proficiencies; an action may name the save (Reflex).
      const named = ability.trim().toUpperCase();
      const key = named in stats ? named : saveAbilityForAdapter(adapter, ability);
      const score = stats[key] ?? missingAbilityScore(adapter);
      const mod = adapter.abilityModifier(score);
      if (mode === 'check') return mod;
      const profs = fromJsonText<string[]>(character.saveProficiencies, []).map((a) => a.toUpperCase());
      return mod + (profs.includes(key) ? this.proficiencyBonus(adapter, character.level) : 0);
    }
    return this.creatureModifier(row, ability, adapter, mode);
  }

  /** What a creature adds for a save or an ability: its own statblock, then its compendium entry. */
  private creatureModifier(row: typeof combatants.$inferSelect, ability: string, adapter: RuleSystemAdapter, mode: 'save' | 'check'): number {
    const abilityScores = this.inlineStatblock(row)?.abilityScores;
    return creatureSaveModifier(
      adapter,
      { data: this.statblockData(row) ?? {}, ...(abilityScores ? { abilityScores, abilityRepresentation: 'score' as const } : {}) },
      ability,
      mode,
    );
  }

  /** Parse inline homebrew statblock JSON from a combatant row (issue #425). */
  private inlineStatblock(row: typeof combatants.$inferSelect): CombatantStatblock | null {
    if (!row.statblockJson) return null;
    const parsed = CombatantStatblock.safeParse(fromJsonText(row.statblockJson, null));
    return parsed.success ? parsed.data : null;
  }

  /**
   * All structured actions for a combatant: inline statblock first, else expanded
   * compendium statblock actions (issue #425).
   */
  combatantActions(actor: typeof combatants.$inferSelect, campaignId: number): CharacterAction[] {
    const inline = this.inlineStatblock(actor);
    if (inline) return combatantActionsFromStatblock(inline);
    const data = this.statblockData(actor);
    if (!data) return [];
    return expandStatblockActions(data, this.adapterForCampaign(campaignId), this.ruleSystemOf(campaignId));
  }

  /**
   * A combatant's linked compendium entry as a statblock, or null without one (issue #2241): what
   * an edit to an unedited compendium monster starts from. The actions are the ones combat already
   * lists, so their order, names and spent uses stay the same after the edit.
   */
  compendiumStatblock(row: Pick<typeof combatants.$inferSelect, 'encounterId' | 'ruleEntryId'>, campaignId: number): CombatantStatblock | null {
    const data = this.statblockData(row);
    if (!data) return null;
    const adapter = this.adapterForCampaign(campaignId);
    const ruleSystem = this.ruleSystemOf(campaignId);
    return { ...statblockFromRuleEntry(data, adapter, ruleSystem).statblock, actions: expandStatblockActions(data, adapter, ruleSystem) };
  }

  private ruleSystemOf(campaignId: number): string {
    return this.db.select({ ruleSystem: campaigns.ruleSystem }).from(campaigns).where(eq(campaigns.id, campaignId)).get()?.ruleSystem ?? '';
  }

  /**
   * Structured actions granted by a character's currently EQUIPPED inventory items
   * (issue #1326) — an item only contributes when it carries an authored
   * `equippedAction` (compendium-derived auto-generation is out of scope; see the
   * issue). Ordered by item id so the index space is stable across calls, which
   * matters because {@link listUsableActions} and {@link resolveSpec} both append
   * these AFTER the character's manually-authored `character.actions`, and the apply
   * path resolves an action purely by that combined index/name. Each row carries the
   * equipping item's name (issue #1901) so callers can label it "equipped: <item>"
   * without a second inventory lookup.
   */
  /**
   * The actions this character's equipped items grant (issues #1326, #1901, #2097).
   *
   * An item's stored `equippedAction` is only ever a HUMAN-authored one. When there is none,
   * the action is DERIVED here, at read time, from the item's accepted compendium snapshot and
   * this wielder — the same computation `InventoryService` runs when it serves the item, so
   * the encounter and the inventory sheet cannot disagree about what a weapon does. Nothing is
   * cached: the derivation's inputs (snapshot, stats, level, rule system, item name) belong to
   * four different modules, and computing on the way out is what makes a stale action
   * unrepresentable rather than merely unlikely.
   */
  private equippedItemActionRows(
    character: Pick<typeof characters.$inferSelect, 'id' | 'campaignId' | 'stats' | 'level' | 'weaponProficiencies'>,
  ): Array<{ action: CharacterAction; itemName: string }> {
    const rows = this.db
      .select({
        name: inventoryItems.name,
        equippedAction: inventoryItems.equippedAction,
        compendiumSnapshot: inventoryItems.compendiumSnapshot,
        ruleEntryId: inventoryItems.ruleEntryId,
      })
      .from(inventoryItems)
      .where(
        and(
          eq(inventoryItems.characterId, character.id),
          eq(inventoryItems.campaignId, character.campaignId),
          eq(inventoryItems.equipped, true),
          isNull(inventoryItems.deletedAt),
        ),
      )
      .orderBy(inventoryItems.id)
      .all();
    const actions: Array<{ action: CharacterAction; itemName: string }> = [];
    let adapter: RuleSystemAdapter | null = null;
    const wielder = {
      stats: fromJsonText<Record<string, number>>(character.stats, {}),
      level: character.level,
      // Issue #2144 — the wielder's recorded weapon training. Read here as well as in
      // `InventoryService` so the encounter card and the inventory sheet keep deriving the
      // same numbers; passing it in only one of the two is how they would drift.
      weaponProficiencies: fromJsonText<Record<string, string>>(character.weaponProficiencies, {}),
    };
    for (const row of rows) {
      if (row.equippedAction) {
        const parsed = CharacterAction.safeParse(fromJsonText(row.equippedAction, null));
        // A stored action with no mechanics beyond its name is read as absent here too
        // (issue #2144), so the encounter card and the inventory sheet keep agreeing about
        // which items have an authored action and which fall through to derivation.
        if (parsed.success && equippedActionHasContent(parsed.data)) {
          actions.push({ action: parsed.data, itemName: row.name });
          continue;
        }
      }
      const data = this.equippedItemCompendiumData(row.compendiumSnapshot, row.ruleEntryId);
      if (!data) continue;
      // Resolved lazily and reused: an inventory of non-weapons should not cost a campaign
      // lookup, and one with ten weapons should not cost ten.
      adapter ??= this.adapterForCampaign(character.campaignId);
      const derived = deriveEquippedItemAction({ itemName: row.name, data, character: wielder, adapter });
      if (derived) actions.push({ action: derived, itemName: row.name });
    }
    return actions;
  }

  /**
   * An equipped item's compendium payload: its ACCEPTED snapshot first, falling back to the
   * live rule entry only for an item that never took one. The snapshot is authoritative for
   * the same reason it exists — a compendium edit nobody has accepted must not silently change
   * what a character's weapon does mid-encounter.
   */
  private equippedItemCompendiumData(snapshotJson: string | null, ruleEntryId: number | null): Record<string, unknown> | null {
    const snapshot = fromJsonText<{ dataJson?: string } | null>(snapshotJson, null);
    const dataJson =
      snapshot?.dataJson ??
      (ruleEntryId != null
        ? (this.db.select({ dataJson: ruleEntries.dataJson }).from(ruleEntries).where(eq(ruleEntries.id, ruleEntryId)).get()?.dataJson ?? null)
        : null);
    if (!dataJson) return null;
    return fromJsonText<Record<string, unknown> | null>(dataJson, null);
  }

  /**
   * A character's full usable-action list (issue #1326, #1901): hand-authored sheet actions
   * FIRST, then equipped-item actions appended — merged, never replacing, and in one stable
   * index space so `resolveSpec`'s actionIndex lookup, `listUsableActions`, AND the `/turn`
   * `suggestedActions` payload (via {@link EncountersService}) all agree on what index N means
   * for this character right now. `itemName` is `null` for a sheet action, the equipping
   * item's name for an equipped-item action — the ONE thing that distinguishes the two halves
   * of the merge for a caller that wants to label the source (issue #1901).
   */
  characterUsableActionRows(
    character: Pick<typeof characters.$inferSelect, 'id' | 'campaignId' | 'actions' | 'stats' | 'level' | 'weaponProficiencies'>,
  ): Array<{ row: Record<string, unknown>; itemName: string | null }> {
    const manual = fromJsonText<Array<Record<string, unknown>>>(character.actions, []);
    const equipped = this.equippedItemActionRows(character);
    // Issue #1901 review (chatgpt-codex-connector P2): `character.actions` is itself capped
    // at 100 entries (packages/schema `actions: z.array(CharacterAction).max(100)`), and
    // `ActionResolveRequest.actionIndex` only accepts 0-99 — so a character already at the
    // sheet-action maximum would push every appended equipped-item action to index >= 100,
    // where it can never be resolved (and the /turn payload's own `out.slice(0, 100)` would
    // silently drop it too). Cap the SAME merged index space every caller of this method
    // shares (listUsableActions, resolveSpec, and EncountersService's /turn payload) here,
    // once, so nothing this method ever returns can land outside the resolvable range.
    return [
      ...manual.map((row) => ({ row, itemName: null as string | null })),
      ...equipped.map(({ action, itemName }) => ({ row: action as unknown as Record<string, unknown>, itemName })),
    ].slice(0, 100);
  }

  private characterActionRows(
    character: Pick<typeof characters.$inferSelect, 'id' | 'campaignId' | 'actions' | 'stats' | 'level' | 'weaponProficiencies'>,
  ): Array<Record<string, unknown>> {
    return this.characterUsableActionRows(character).map((x) => x.row);
  }

  private actionToUsable(a: CharacterAction, index: number, actionUsesJson: string | null): UsableAction {
    const spec = a.spec ?? null;
    const usesKey = spec ? this.usesKeyFor('statblock', actionFingerprint(a)) : null;
    return UsableAction.parse({
      index,
      name: a.name,
      kind: a.kind ?? '',
      mode: spec?.mode ?? 'none',
      toHit: a.toHit ?? '',
      damage: a.damage ?? '',
      notes: a.notes ?? '',
      resolvable: isResolvableSpec(spec),
      spec,
      uses: spec ? this.usesSnapshotFor(actionUsesJson, usesKey, spec.uses) : null,
    });
  }

  /**
   * Build the persisted spend-map key for an action (issue #1921) — the server's content
   * fingerprint plus a source tag distinguishing a character sheet/equipped-item action
   * from a monster/NPC statblock action, so the two spaces can never collide even if a
   * coincidental content match ever occurred. The SAME key is used to spend (applyInternal),
   * refund (undo), list (listUsableActions), and force-toggle (EncountersService.updateCombatant)
   * a given action's uses — computed here once so none of those call sites can drift apart.
   */
  private usesKeyFor(source: 'character' | 'statblock', fingerprint: string): string {
    return `${source}:${fingerprint}`;
  }

  /**
   * Remaining-uses snapshot for one action (issue #1921) — null for an at-will action (no
   * pool to report). Reads the actor's persisted spend map by the exact key
   * resolve()/applyInternal() spend against, so a listing can never disagree with what an
   * apply would actually do. Spend is clamped into `[0, max]` defensively — a statblock
   * edit that shrinks `uses.max` below a previously-recorded spend must not report a
   * negative `available`.
   */
  private usesSnapshotFor(actionUsesJson: string | null, usesKey: string | null, uses: ActionUses): UsableActionUses | null {
    const max = effectiveActionUsesMax(uses);
    if (max <= 0 || !usesKey) return null;
    const spentRaw = fromJsonText<Record<string, { spent?: number }>>(actionUsesJson, {})[usesKey]?.spent ?? 0;
    const spent = Math.max(0, Math.min(spentRaw, max));
    return UsableActionUses.parse({ max, recharge: uses.recharge, spent, available: Math.max(0, max - spent) });
  }

  /**
   * All of a combatant's CURRENT actions that carry a limited-use pool (recharge or X/day),
   * each with the exact spend key applyInternal()/undo() use (issue #1921). Shared by the
   * turn-tick recharge roll (EncountersService.nextTurn/undoTurn) so it rolls against
   * precisely the same identity a spend/refund would — a sheet edit that changes an
   * action's content (and therefore its fingerprint) orphans its old spend key rather than
   * silently rolling a stale one.
   */
  usesTrackedActions(actor: typeof combatants.$inferSelect, campaignId: number): Array<{ key: string; name: string; uses: ActionUses }> {
    const out: Array<{ key: string; name: string; uses: ActionUses }> = [];
    const character = this.linkedCharacter(actor);
    if (character) {
      for (const { row } of this.characterUsableActionRows(character)) {
        const parsed = ActionSpec.safeParse((row as Record<string, unknown>)?.spec);
        if (!parsed.success || effectiveActionUsesMax(parsed.data.uses) <= 0) continue;
        out.push({
          key: this.usesKeyFor('character', actionFingerprint(row)),
          name: String((row as Record<string, unknown>)?.name ?? 'Action'),
          uses: parsed.data.uses,
        });
      }
      return out;
    }
    for (const action of this.combatantActions(actor, campaignId)) {
      const spec = action.spec;
      if (!spec || effectiveActionUsesMax(spec.uses) <= 0) continue;
      out.push({ key: this.usesKeyFor('statblock', actionFingerprint(action)), name: action.name, uses: spec.uses });
    }
    return out;
  }

  /**
   * Resolve a combatant's uses-tracked action, by index or name, to its current spend key +
   * effective max (issue #1921) — the DM force-toggle patch (EncountersService.updateCombatant)
   * shares this with resolve()/apply() so all three agree on exactly the same key, rather than
   * the DM patch (which names an action by index/name, never the opaque internal key) risking
   * a second, drifted notion of "this action's identity".
   */
  resolveActionUsesTarget(
    actor: typeof combatants.$inferSelect,
    actionRef: { actionIndex?: number; actionName?: string },
    campaignId: number,
  ): { key: string; max: number; name: string; uses: ActionUses } {
    const { spec, name, usesKey } = this.resolveSpec(
      actor,
      {
        actorCombatantId: actor.id,
        actionIndex: actionRef.actionIndex,
        actionName: actionRef.actionName,
        targetIds: [],
        commit: false,
      },
      campaignId,
    );
    const max = effectiveActionUsesMax(spec.uses);
    if (max <= 0 || !usesKey) {
      throw new BadRequestException(`"${name}" has no limited-use pool to override.`);
    }
    return { key: usesKey, max, name, uses: spec.uses };
  }

  /**
   * The abilities and the level that count for the attack bonus and the DC of a combatant's own
   * actions. A creature uses the same rule as for its ability checks.
   */
  private actorStats(row: typeof combatants.$inferSelect, adapter: RuleSystemAdapter): { stats: ActorAbilities; level: number } {
    const character = this.linkedCharacter(row);
    if (!character) return { stats: (ability) => this.creatureModifier(row, ability, adapter, 'check'), level: 1 };
    // A statblock on a character's own row counts before the sheet.
    const data = this.statblockData(row);
    const scores = this.inlineStatblock(row)?.abilityScores ?? (data && adapter.mapStatblock(data).abilityScores);
    if (scores) return { stats: normalizeStats(scores as Record<string, number>), level: 1 };
    return { stats: normalizeStats(fromJsonText<Record<string, number>>(character.stats, {})), level: character.level };
  }

  private isCombatantControlledBy(row: typeof combatants.$inferSelect, user: RequestUser, role?: Role): boolean {
    if (role !== undefined && !roleAtLeast(role, 'player')) return false;
    if (row.controllerUserId !== null && String(row.controllerUserId) === String(user.id)) {
      return true;
    }
    const character = this.linkedCharacter(row);
    return character !== null && character.ownerUserId === user.id;
  }

  /** A player may act only with their owned character while it holds the live combat turn. */
  private assertPlayerActiveTurn(encounter: typeof encounters.$inferSelect, actor: typeof combatants.$inferSelect, role: Role): void {
    if (!this.isPlayerActiveTurn(encounter, actor, role)) {
      throw new ForbiddenException('Players may only resolve or apply actions on their active turn.');
    }
  }

  private isPlayerActiveTurn(encounter: typeof encounters.$inferSelect, actor: typeof combatants.$inferSelect, role: Role): boolean {
    return role === 'dm' || (encounter.status === 'running' && encounter.turnPhase === 'combatant' && encounter.currentCombatantId === actor.id);
  }

  /**
   * Issue #1901 review (chatgpt-codex-connector P1): reject a lookup-by-index/name whose
   * result doesn't match the caller's `expectedSpec` — closes the gap the plain name check
   * in {@link resolveSpec} leaves open when two rows in the SAME merged list share a name
   * (character sheet actions and equipped-item actions are both free-named, and the service
   * already knows names aren't unique — that's exactly why `actionFingerprint` exists for the
   * apply-time check below). Content is compared via the SAME canonicalized-hash approach as
   * `actionFingerprint`, but applied to the PARSED `ActionSpec` on both sides — never the raw
   * sheet-JSON row — so an unrelated extra key on the stored row can't produce a false
   * mismatch against a client that only ever sees the normalized `ActionSpec` shape.
   */
  private assertExpectedSpecMatches(req: ActionResolveRequest, name: string, spec: ActionSpec): void {
    if (req.expectedSpec === undefined) return;
    if (actionFingerprint(spec) !== actionFingerprint(ActionSpec.parse(req.expectedSpec))) {
      throw new BadRequestException(`Action "${name}" changed or moved before it could be applied.`);
    }
  }

  /** Resolve the structured spec for an action request: inline spec, sheet action, or statblock action. */
  private resolveSpec(
    actor: typeof combatants.$inferSelect,
    req: ActionResolveRequest,
    campaignId: number,
  ): { spec: ActionSpec; name: string; actionIndex: number | null; actionFingerprint: string | null; usesKey: string | null } {
    if (req.spec) {
      const spec = ActionSpec.parse(req.spec);
      if (!isResolvableSpec(spec)) {
        throw new BadRequestException('The inline action spec has no resolvable mode/DC/attack — fall back to a statblock rather than inventing numbers.');
      }
      // Empty string distinguishes an intentionally inline action from a legacy row with no
      // fingerprint. Inline actions have no sheet identity to compare at apply time — and
      // therefore no stable identity to key a persisted uses-spend against either (issue
      // #1921): an ad-hoc spec's uses (if any) are never tracked across calls.
      return { spec, name: req.actionName ?? 'Action', actionIndex: null, actionFingerprint: '', usesKey: null };
    }
    const character = this.linkedCharacter(actor);
    if (character) {
      // Issue #1326: sheet actions + equipped-item actions, same combined index space
      // listUsableActions() returns.
      const actions = this.characterActionRows(character);
      let idx = req.actionIndex ?? -1;
      if (idx < 0 && req.actionName) idx = actions.findIndex((a) => String(a?.name ?? '') === req.actionName);
      if (idx < 0 || idx >= actions.length) {
        throw new NotFoundException(`Action ${req.actionName ?? req.actionIndex} not found on this character.`);
      }
      const raw = actions[idx];
      const name = String(raw?.name ?? 'Action');
      if (req.actionIndex !== undefined && req.actionName && name !== req.actionName) {
        throw new BadRequestException(`Action "${req.actionName}" changed or moved before it could be applied.`);
      }
      const parsed = ActionSpec.safeParse(raw?.spec);
      if (!parsed.success || !isResolvableSpec(parsed.data)) {
        throw new BadRequestException(
          `"${name}" has no resolvable structured spec — fall back to its statblock (toHit/damage/notes) rather than inventing numbers.`,
        );
      }
      this.assertExpectedSpecMatches(req, name, parsed.data);
      return { spec: parsed.data, name, actionIndex: idx, actionFingerprint: actionFingerprint(raw), usesKey: this.usesKeyFor('character', actionFingerprint(raw)) };
    }
    const statActions = this.combatantActions(actor, campaignId);
    let idx = req.actionIndex ?? -1;
    if (idx < 0 && req.actionName) idx = statActions.findIndex((a) => a.name === req.actionName);
    if (idx < 0 || idx >= statActions.length) {
      if (statActions.length === 0) {
        throw new BadRequestException(
          'This combatant has no sheet actions; pass an inline `spec` to resolve an ad-hoc action.',
        );
      }
      throw new NotFoundException(`Action ${req.actionName ?? req.actionIndex} not found on this combatant.`);
    }
    const action = statActions[idx];
    if (req.actionIndex !== undefined && req.actionName && action.name !== req.actionName) {
      throw new BadRequestException(`Action "${req.actionName}" changed or moved before it could be applied.`);
    }
    const parsed = ActionSpec.safeParse(action.spec);
    if (!parsed.success || !isResolvableSpec(parsed.data)) {
      throw new BadRequestException(
        `"${action.name}" has no resolvable structured spec — fall back to its statblock (toHit/damage/notes) rather than inventing numbers.`,
      );
    }
    this.assertExpectedSpecMatches(req, action.name, parsed.data);
    return { spec: parsed.data, name: action.name, actionIndex: idx, actionFingerprint: actionFingerprint(action), usesKey: this.usesKeyFor('statblock', actionFingerprint(action)) };
  }

  // -------------------------------------------------------------------------
  // List usable actions
  // -------------------------------------------------------------------------

  /**
   * List a combatant's usable actions (issue #414, #425, #1326). Characters use their
   * hand-authored sheet actions PLUS any equipped inventory item's action (merged, in
   * that order — equipping a longsword adds an attack without touching the manually
   * authored list); monsters/NPCs use inline statblocks or expanded compendium actions.
   * A player may list their own character's actions. A delegated controller may list
   * monster/NPC actions only after the DM reveals that combatant's statblock; those
   * actions contain the same to-hit, damage, notes, and structured specs as the source.
   */
  listUsableActions(encounterId: number, combatantId: number, user: RequestUser, role: Role): UsableAction[] {
    const encounter = this.encounterRowOrThrow(encounterId);
    const combatant = this.combatantRowOrThrow(encounterId, combatantId);
    const isDm = role === 'dm';
    if (!isDm && !this.isCombatantControlledBy(combatant, user, role)) {
      throw new ForbiddenException('You may only list actions for your own character or a controlled combatant.');
    }
    const character = this.linkedCharacter(combatant);
    if (character) {
      const rows = this.characterUsableActionRows(character);
      return rows.map(({ row: a, itemName }, index) => {
        const parsed = ActionSpec.safeParse(a?.spec);
        const spec = parsed.success ? parsed.data : null;
        const usesKey = spec ? this.usesKeyFor('character', actionFingerprint(a)) : null;
        return UsableAction.parse({
          index,
          name: String(a?.name ?? ''),
          kind: typeof a?.kind === 'string' ? a.kind : '',
          mode: spec?.mode ?? 'none',
          toHit: typeof a?.toHit === 'string' ? a.toHit : '',
          damage: typeof a?.damage === 'string' ? a.damage : '',
          notes: typeof a?.notes === 'string' ? a.notes : '',
          resolvable: isResolvableSpec(spec),
          spec,
          // Issue #1901: tag which equipped item granted this action; empty for a sheet action.
          source: itemName ? `equipped: ${itemName}`.slice(0, 220) : '',
          uses: spec ? this.usesSnapshotFor(combatant.actionUses, usesKey, spec.uses) : null,
        });
      });
    }
    if (!isDm && !combatant.statblockRevealed) return [];
    return this.combatantActions(combatant, encounter.campaignId).map((a, index) => this.actionToUsable(a, index, combatant.actionUses));
  }

  // -------------------------------------------------------------------------
  // Resolve (+ optional atomic commit)
  // -------------------------------------------------------------------------

  /** Determine the apply policy + whether THIS caller may commit, from campaign settings + role. */
  private policyFor(campaignId: number, actor: typeof combatants.$inferSelect, user: RequestUser, role: Role): { policy: ActionApplyPolicy; canApply: boolean } {
    if (role === 'dm') return { policy: 'automatic', canApply: true };
    // Issue #1450 defense in depth: this service must be safe regardless of how it is
    // called (REST route or MCP tool) or what upstream gate ran, since both call sites
    // resolve the caller's role from the SAME `requireMember(..., { write: true })`-style
    // helper that a viewer also passes. A viewer owns nothing to act with under normal
    // play, but must never be treated as authorized to apply consequences even if some
    // future caller forgets the role gate.
    if (!roleAtLeast(role, 'player')) {
      throw new ForbiddenException('Viewers may not resolve or apply combat actions.');
    }
    // Non-DM: must own the actor character (enforced by the caller before this point).
    const c = this.db
      .select({ dmControlsTurns: campaigns.dmControlsTurns, requireDmTurnConfirmation: campaigns.requireDmTurnConfirmation })
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .get();
    if (c?.requireDmTurnConfirmation) return { policy: 'dm-confirmed', canApply: false };
    if (c?.dmControlsTurns) return { policy: 'player-declares', canApply: false };
    return { policy: 'automatic', canApply: true };
  }

  /**
   * Resolve an action into a full preview, and — when `commit` is set and the caller is
   * authorized under the policy — apply it atomically in the same call. A monster/NPC-actor
   * action is DM-only; a player may act only with their own PC on its active turn.
   */
  resolve(encounterId: number, req: ActionResolveRequest, user: RequestUser, role: Role): ActionResolveResult {
    const encounter = this.encounterRowOrThrow(encounterId);
    const actor = this.combatantRowOrThrow(encounterId, req.actorCombatantId);
    const isDm = role === 'dm';

    // Authorization: monster/NPC actions are DM-only; a player may act only with their own PC or controlled combatant.
    if (!isDm) {
      if (!this.isCombatantControlledBy(actor, user, role)) {
        throw new ForbiddenException(
          'Only the DM may resolve a monster/NPC action unless you control it; a player may act only with their own character or a controlled combatant.',
        );
      }
      if (!this.linkedCharacter(actor) && !actor.statblockRevealed && req.spec === undefined) {
        throw new ForbiddenException('The DM must reveal this combatant’s statblock before its listed actions can be resolved.');
      }
      this.assertPlayerActiveTurn(encounter, actor, role);
    }

    const adapter = this.adapterForCampaign(encounter.campaignId);
    const { spec, name, actionIndex, actionFingerprint: selectedActionFingerprint, usesKey } = this.resolveSpec(actor, req, encounter.campaignId);
    // The caller picks every number of an inline spec, so free looks would answer any question
    // about a creature's armor class or saves.
    if (!isDm && req.spec && !req.commit) {
      throw new BadRequestException('Only an action on the sheet can be looked at first. Send commit: true to use this one.');
    }
    const { policy, canApply } = this.policyFor(encounter.campaignId, actor, user, role);

    // Validate target legality (count + at least one when the action needs a target).
    const targetIds = req.targetIds;
    if (spec.targets.count > 0 && targetIds.length === 0) {
      throw new BadRequestException(`"${name}" needs at least one target.`);
    }
    if (spec.targets.count > 0 && targetIds.length > spec.targets.count) {
      throw new BadRequestException(`"${name}" targets at most ${spec.targets.count}, got ${targetIds.length}.`);
    }

    // Many saves of one creature in one roll would tell its bonus.
    if (!isDm && (spec.mode !== 'attack' || spec.targets.count === 0) && new Set(targetIds).size < targetIds.length) {
      throw new BadRequestException(`"${name}" can name each target only once.`);
    }

    // Until a player uses an action, every look of the turn shows the same dice for each target, whoever
    // else is named and in whatever order. That holds across actions: a player edits their own sheet, so
    // a copy or a changed action must not be a new roll. A declaration is no look: the DM decides on it.
    const request = actionFingerprint({ name, spec, rollMode: req.rollMode ?? 'normal', targetIds: [...targetIds].sort((a, b) => a - b) });
    const looks = !isDm && canApply;
    const before = looks ? this.playerLook(encounter, actor.id) : null;
    const dice: PlayerLook['dice'] = { ...before?.dice };
    const rollFor = (target: string): ActionRollFn => {
      const count = new Map<number, number>();
      return (expr) =>
        rollDice(expr, (sides) => {
          const nth = count.get(sides) ?? 0;
          count.set(sides, nth + 1);
          return (dice[`${target}|d${sides}|${nth}`] ??= rollOne(sides));
        });
    };
    const { stats: actorStats, level } = this.actorStats(actor, adapter);
    const prof = this.proficiencyBonus(adapter, level);

    // A non-DM reads a hidden creature's name as their encounter view shows it. The stored
    // resolution keeps the real one, for the DM's log.
    const nameFor = (row: typeof combatants.$inferSelect): string =>
      !isDm && hiddenIdentityCombatantIds(this.db, [row]).size > 0 ? UNKNOWN_COMBATANT_LABEL : row.name;

    const resolvedTargets: ResolvedTarget[] = [];
    const visibleTargetNames: string[] = [];
    const visibleSaveTotals: Array<number | null> = [];
    // An area rolls its damage once for everyone in it; separate targets each get their own roll.
    const areaDice = spec.targets.count === 0 ? new Map(before?.areaDice) : undefined;
    for (const [i, tid] of targetIds.entries()) {
      const roll = (what: string) => rollFor(`${tid}|${targetIds.slice(0, i).filter((id) => id === tid).length}|${what}`);
      const target = this.combatantRowOrThrow(encounterId, tid);
      this.assertTargetAllowed(spec.targets.allow, actor, target, name);
      const visibleName = nameFor(target);
      visibleTargetNames.push(visibleName);
      const resolved = this.resolveOneTarget(spec, name, adapter as unknown as ResolverAdapter, encounter, actor, actorStats, prof, roll, target, visibleName, req.rollMode, areaDice);
      resolvedTargets.push(resolved);
      // Next to the natural roll, a creature's total would tell a player its save bonus.
      visibleSaveTotals.push(target.kind === 'character' ? resolved.saveTotal : null);
    }

    const resolution = this.buildResolution(spec, name, actor, resolvedTargets);

    // Issue #1451 (review): bound action_pending_resolutions growth BEFORE inserting another
    // row — every resolve (including a preview the player never applies) would otherwise
    // accumulate a permanent row, since the table used to be pruned only on apply. Sweeping
    // this encounter's stale/excess rows on every resolve call bounds growth to (live
    // encounters) × (TTL window of resolve traffic) rather than "however many times anyone has
    // ever previewed" — see sweepStalePendingResolutions's doc comment for the state-dependent
    // lifetime this now enforces.
    this.sweepStalePendingResolutions(encounter, !canApply, user, role);

    // Mint the chain id HERE, at resolve time, and persist the EXACT resolution the server
    // just computed — regardless of whether this call also commits it. This is the only copy
    // `/actions/apply` will ever read: a later apply takes `{ chainId }` alone, so a
    // client-edited `totalDamage` (or an injected condition/effect never in the action spec)
    // in the request body is simply never consulted.
    //
    // When the campaign policy prevents THIS caller from applying immediately, the only way this
    // resolution is ever consumed is a later, separate DM `apply()` call — a genuine declaration,
    // exempt from the TTL (see the sweep's doc comment). A collaborative AI handoff can turn an
    // initially automatic preview into that same kind of pending human decision; the driver marks
    // that persisted chain with `retainPendingChainForConfirmation()` when it queues the approval.
    const chainId = before?.request === request ? before.chainId : this.mintChainId();
    // One set of dice is good for one use, so another look takes the place of the last one.
    if (before && before.chainId !== chainId) {
      this.db.delete(actionPendingResolutions).where(eq(actionPendingResolutions.id, before.chainId)).run();
    }
    const look = looks ? { look: { request, dice, areaDice: [...(areaDice ?? before?.areaDice ?? [])] } satisfies PlayerLook } : {};
    const stored = { ...resolution, ...(req.spec ? { inlineSpec: spec } : {}), ...look };
    this.persistPendingResolution(encounter, actor, chainId, stored, actionIndex, selectedActionFingerprint, !canApply, encounter.round, encounter.turnVersion);
    // Every declaration rolls anew, so the DM can see how many there were.
    if (!canApply) {
      void this.audit
        .log({
          actor: auditActor(user),
          actorRole: role,
          action: 'encounter.action.declared',
          entityType: 'encounter',
          entityId: encounter.id,
          campaignId: encounter.campaignId,
          detail: JSON.stringify({ chainId, actionName: name, actorCombatantId: actor.id, targetIds }),
        })
        .catch(() => undefined);
    }

    let applied = false;
    let undoToken: ActionUndoToken | null = null;
    if (req.commit && canApply) {
      // Cheap backstop (issue #1451), even though this resolution is already the server's own
      // roll: bound each target's damage/heal/temp-HP against what this exact dice spec could
      // ever produce, so a future caller of applyInternal (or a bug in this round trip) cannot
      // silently commit a number the spec itself could never have rolled.
      this.assertResolutionWithinSpecBounds(spec, resolution);
      const fullToken = this.applyInternal(
        encounter,
        resolution,
        actor,
        user,
        role,
        spec.targets.allow,
        chainId,
        encounter.round,
        encounter.turnVersion,
        { key: usesKey, max: effectiveActionUsesMax(spec.uses), label: describeActionUses(spec.uses) },
      );
      undoToken = this.undoTokenFor(fullToken, encounter, user, role);
      applied = true;
    }
    // Issue #1928: label, don't block — signal whether the maths just run above (d20 vs AC,
    // 5e-shaped proficiency) is actually audited for this campaign's rule system, rather than
    // presenting it as universally correct. Never gates `commit`; see the field's doc comment.
    //
    // Review (Copilot #1981): read `adapter.resolverMath` directly rather than hardcoding
    // RESOLVER_MATH_D20_5E, so the gate and the reported profile cannot drift apart if a
    // second profile is ever declared. This is safe today AND self-consistent by construction:
    // resolverImplementsSystemMath's only possible `true` branch is the strict equality
    // `adapter.resolverMath === RESOLVER_MATH_D20_5E`, which itself requires `resolverMath` to
    // be defined (and equal to that one value) — the ternary here is defensive, not load-
    // bearing, since `ResolverMathProfile` has exactly one member today.
    const systemMathSupported = resolverImplementsSystemMath(adapter);
    const mathProfile = systemMathSupported ? (adapter.resolverMath ?? null) : null;
    // The DM-only fields state the creature's armor class, which a player may not read
    // (issue #2228). apply() uses the persisted resolution, so nothing needs them sent back.
    const visibleResolution = isDm
      ? resolution
      : {
          ...this.buildResolution(
            spec,
            name,
            { ...actor, name: nameFor(actor) },
            resolvedTargets.map((t, i) => ({
              ...t,
              name: visibleTargetNames[i],
              vsValue: null,
              vsEac: false,
              saveTotal: visibleSaveTotals[i],
              // The die of a creature's save is shown once the action is used, never for a free look.
              naturalRoll: applied || t.saveTotal === visibleSaveTotals[i] ? t.naturalRoll : null,
              dmText: '',
            })),
          ),
          dmSummary: '',
        };
    return ActionResolveResult.parse({ resolution: visibleResolution, applied, canApply, policy, undoToken, chainId, systemMathSupported, mathProfile });
  }

  /** Resolve a single target: roll attack or the target's save, classify, roll damage, apply defences. */
  private resolveOneTarget(
    spec: ActionSpec,
    actionName: string,
    adapter: ResolverAdapter,
    encounter: typeof encounters.$inferSelect,
    actor: typeof combatants.$inferSelect,
    actorStats: ActorAbilities,
    prof: number,
    /** Dice for one purpose. A look does not show the die of a creature's save, so that one is kept apart. */
    rollFor: (what: string) => ActionRollFn,
    target: typeof combatants.$inferSelect,
    /** The target's name as the caller may read it, for a refusal. */
    visibleName: string,
    rollMode?: 'normal' | 'advantage' | 'disadvantage' | 'crit',
    areaDice?: Map<string, number>,
  ): ResolvedTarget {
    const base = {
      combatantId: target.id,
      name: target.name,
      attackTotal: null as number | null,
      naturalRoll: null as number | null,
      vsValue: null as number | null,
      vsEac: false,
      escalationDie: 0,
      escalationApplied: false,
      escalationPrevented: false,
      saveTotal: null as number | null,
      saveDc: null as number | null,
      degree: null as ResolvedTarget['degree'],
      damage: [] as ResolvedTarget['damage'],
      totalDamage: 0,
      healing: 0,
      tempHp: 0,
      effects: [] as ResolvedTarget['effects'],
    };

    let outcome: OutcomeKey;
    let critical = false;
    let playerVerb = '';
    let dmDetail = '';

    if (spec.mode === 'attack') {
      const attack = computeAttackModifier(spec, adapter, actorStats, prof);
      let modifier = attack.modifier;
      const escalationDie = adapter.id === ARCHMAGE_ADAPTER_ID ? Math.max(0, Math.min(6, encounter.escalationDie ?? 0)) : 0;
      const escalationPrevented = adapter.id === ARCHMAGE_ADAPTER_ID && actor.kind === 'character' && this.isFearPreventingEscalation(actor);
      const escalationApplied = actor.kind === 'character' && escalationDie > 0 && !escalationPrevented;
      if (escalationApplied) modifier += escalationDie;
      const isStarfinder = adapter.id === STARFINDER_ADAPTER_ID;
      const damageTypes = pickOutcomeBranch(spec, 'hit')?.damage.map((part) => part.type) ?? [];
      // A target without a known EAC is still attacked at its KAC, and the DM's line says so.
      const eac = isStarfinder && starfinderAttackTargetsEac(damageTypes) ? this.targetEac(target) : null;
      const ac = eac ?? this.targetDefenseValue(target, adapter as unknown as RuleSystemAdapter);
      if (ac === null) {
        throw new BadRequestException(
          `Target "${visibleName}" has no known AC. ` +
            (target.characterId !== null
              ? 'Set the armor class on their character sheet, then attack again.'
              : 'The DM can set the armor class under "Edit statblock" on its row in the encounter, then attack again. If it has no statblock there, decide the hit by hand.'),
        );
      }
      // #1598 — the roll AND its classification are the adapter's own, not this resolver's:
      // resolveAttackForAdapter asks adapter.resolveAttack when the system declared one (OSR's
      // descending-AC thac0 comparison, Open Legend's exploding dice pool — see each adapter's
      // own resolveAttack for why), and falls back to defaultAttackRoll (today's d20-vs-ascending
      // -AC behaviour, byte-identical) for every adapter that has not. The resolver does not ask
      // "which system is this" itself — see osr-adapter.ts / index.ts's OpenLegendAdapter for
      // where that decision actually lives.
      const rollModeForAttack = rollMode === 'advantage' || rollMode === 'disadvantage' ? rollMode : undefined;
      const attackResult = resolveAttackForAdapter(adapter, { modifier, targetAc: ac, roll: rollFor('attack'), rollMode: rollModeForAttack });
      const { total, naturalRoll: nat, outcome: resolvedOutcome } = attackResult;
      // A forced `crit` is only honoured where the system HAS critical hits (#2115 review).
      // The client names the mode, so without this an OSR or Open Legend caller could ask for
      // one through REST or MCP and have the resolver mint an outcome the adapter's own
      // `resolveAttack` can never return — then commit its doubled damage. Enforced here, in
      // the shared resolver, so both surfaces are covered by one check rather than each UI
      // remembering to hide the control.
      const critRequestable = rollMode === 'crit' && hasCriticalHitsForAdapter(adapter);
      outcome = critRequestable ? 'crit' : resolvedOutcome;
      // #1598: attack crit — see the save/check branch below for the #1600 counterpart.
      critical = outcome === 'crit';
      base.attackTotal = total;
      base.naturalRoll = nat;
      base.vsValue = ac;
      base.vsEac = eac !== null;
      base.escalationDie = escalationDie;
      base.escalationApplied = escalationApplied;
      base.escalationPrevented = escalationPrevented;
      playerVerb = outcome === 'crit' ? 'critically hits' : outcome === 'hit' ? 'hits' : outcome === 'critMiss' ? 'critically misses' : 'misses';
      const parts = [...attack.breakdown.map((b) => `${b.label} ${b.value >= 0 ? '+' : ''}${b.value}`)];
      if (adapter.id === ARCHMAGE_ADAPTER_ID) {
        if (escalationApplied) parts.push(`escalation die +${escalationDie}`);
        else if (escalationPrevented) parts.push(`escalation die +${escalationDie} blocked by Fear`);
        else if (actor.kind !== 'character') parts.push('no escalation die for monsters/NPCs');
      }
      const detail = parts.length ? `; ${parts.join(', ')}` : '';
      // `nat` is null for a system with no single "natural roll" to show as d20-style evidence
      // (Open Legend's exploding pool) — named separately so the byte-identical `(d20 N +M)`
      // phrasing every existing #414 test asserts on is UNCHANGED for every system that has one.
      const targetLabel = attackResult.targetLabel ?? `${eac !== null ? 'EAC' : isStarfinder ? 'KAC' : 'AC'} ${ac}`;
      dmDetail =
        nat === null
          ? `attack ${total}${detail} vs ${targetLabel} → ${outcome}`
          : `attack ${total} (d20 ${nat} ${signedModifier(modifier)}${detail}) vs ${targetLabel} → ${outcome}`;
    } else if (spec.mode === 'save' || spec.mode === 'check') {
      const { dc } = computeSaveDc(spec.save.dc, adapter, actorStats, prof);
      if (dc === null) throw new BadRequestException(`"${actionName}" has no resolvable DC — resolve manually rather than inventing one.`);
      const saveMod = this.targetSaveModifier(target, spec.save.ability, adapter as unknown as RuleSystemAdapter, spec.mode);
      // Each ability has its own die, or the results of two would tell how far their bonuses are apart.
      // Made-up names, which add nothing, share one.
      const system = adapter as unknown as RuleSystemAdapter;
      const ability = saveAbilityForAdapter(system, spec.save.ability);
      const real = saveMod !== 0 || system.characterSheet?.abilityFields.some((field) => field.key.toUpperCase() === ability);
      const nat = this.rollD20(rollFor(`${spec.mode} ${real ? ability : ''}`), rollMode);
      const total = nat + saveMod;
      const { outcome: o, degree } = classifySaveOutcome(adapter, total, nat, dc);
      outcome = o;
      base.saveTotal = total;
      base.saveDc = dc;
      base.naturalRoll = nat;
      base.degree = degree;
      const savedText = degree === 'criticalSuccess' ? 'critically succeeds' : degree === 'success' ? 'succeeds' : degree === 'criticalFailure' ? 'critically fails' : 'fails';
      playerVerb = `${spec.save.ability || 'the'} ${spec.mode} ${savedText}`;
      dmDetail = `${spec.save.ability || ''} ${spec.mode} ${total} (d20 ${nat} ${signedModifier(saveMod)}) vs DC ${dc} → ${degree}`;
    } else {
      outcome = 'hit'; // mode 'none' shouldn't reach here (isResolvableSpec gates it)
    }

    // Select the outcome branch (with crit → hit / degree fallbacks) and roll its damage.
    const branch = pickOutcomeBranch(spec, outcome);
    // A closed adapter vocabulary lets the shared parser conservatively exclude
    // qualified Open5e display clauses instead of flattening them into unconditional
    // resistance during structured action resolution. `damageTypeCategories` (issue #2150)
    // fans a category token like PF2e's "physical" out to its plain members so the defence
    // applies to a typed Strike rather than being dropped by canonical parsing.
    const defenses = this.targetDefenses(
      target,
      (adapter as unknown as RuleSystemAdapter).damageTypes,
      (adapter as unknown as RuleSystemAdapter).damageTypeCategories,
    );
    if (branch) {
      // Save-for-half: a branch flagged halfDamage with NO damage of its own borrows the
      // failure branch's damage at half (the common "save for half" authoring shape).
      const damageBranch = branch.damage.length === 0 && branch.halfDamage ? pickOutcomeBranch(spec, 'failure') ?? branch : branch;
      const half = branch.halfDamage;
      const outcomes = spec.outcomes as Partial<Record<OutcomeKey, OutcomeBranch>>;
      const successBranch = outcomes.success;
      // #1600 — PF2e/SF2e critical failures double damage for basic saves: the selected
      // damage is the fallback failure branch, and ordinary success is "half that damage".
      // Checks and explicit critFailure branches carry their own degree-specific consequences.
      const basicSave = spec.mode === 'save' && successBranch?.halfDamage === true && successBranch.damage.length === 0;
      const basicSaveCriticalFailure =
        basicSave && base.degree === 'criticalFailure' && outcomes.critFailure === undefined && outcomes.failure === damageBranch;
      // The other end of the same rule: a critical success on a basic save takes no damage. Without
      // a branch of its own it borrows `success`, whose half damage is for an ordinary success only.
      const basicSaveCriticalSuccess = basicSave && base.degree === 'criticalSuccess' && outcomes.critSuccess === undefined;
      // #1053: the crit rule is the SYSTEM's, not 5e's. `criticalDamageRuleForAdapter` returns
      // 'double-dice' for any adapter that has not declared one, so 5e and every unaudited
      // system keep the behaviour they had; PF2e/SF2e now double the total as their rules say.
      const rolled = rollBranchDamage(basicSaveCriticalSuccess ? { ...damageBranch, damage: [] } : damageBranch, rollFor('damage'), { critical: critical || basicSaveCriticalFailure, criticalRule: criticalDamageRuleForAdapter(adapter), areaDice });
      for (const part of rolled.parts) {
        const { final, applied } = applyDamageModifiers(part.amount, part.type, defenses, { half });
        base.damage.push({ type: part.type, amount: final, applied });
        base.totalDamage += final;
      }
      if (branch.healing.trim() !== '') base.healing = Math.max(0, rollFor('healing')(branch.healing).total);
      if (branch.tempHp.trim() !== '') base.tempHp = Math.max(0, rollFor('tempHp')(branch.tempHp).total);
      for (const eff of branch.effects) {
        if (!eff.condition) continue;
        base.effects.push({ condition: eff.condition, rounds: eff.rounds, saveEnds: eff.saveEnds, ongoingDamage: eff.ongoingDamage });
      }
    }

    const conseq: string[] = [];
    if (base.totalDamage > 0) conseq.push(`${base.totalDamage} damage`);
    if (base.healing > 0) conseq.push(`heals ${base.healing}`);
    if (base.tempHp > 0) conseq.push(`${base.tempHp} temp HP`);
    if (base.effects.length > 0) conseq.push(base.effects.map((e) => e.condition).join(', '));
    const playerText = `${playerVerb}${conseq.length ? ` — ${conseq.join(', ')}` : ''}`.trim();
    const resistNote = base.damage
      .filter((d) => d.applied !== 'normal' && d.applied !== 'halved')
      .map((d) => `${d.type} ${d.applied}`)
      .join(', ');
    const dmText = `${dmDetail}${conseq.length ? `; ${conseq.join(', ')}` : ''}${resistNote ? ` [${resistNote}]` : ''}`;

    return ResolvedTarget.parse({ ...base, outcome, playerText, dmText });
  }

  private rollD20(roll: ActionRollFn, rollMode?: 'normal' | 'advantage' | 'disadvantage' | 'crit'): number {
    let expr = '1d20';
    if (rollMode === 'advantage') expr = '2d20kh1';
    else if (rollMode === 'disadvantage') expr = '2d20kl1';
    // The total of a bare d20 roll is the kept face; `rolls` still includes the dropped die.
    return roll(expr).total;
  }

  private buildResolution(spec: ActionSpec, name: string, actor: typeof combatants.$inferSelect, targets: ResolvedTarget[]): ActionResolution {
    const playerLines = targets.map((t) => `${t.name}: ${t.playerText}`);
    const dmLines = targets.map((t) => `${t.name}: ${t.dmText}`);
    // An area may be used with no target: say so before the action is spent.
    if (targets.length === 0) {
      playerLines.push('Nobody is affected.');
      dmLines.push('nobody is affected');
    }
    if (!hasAutomaticEffect(spec)) {
      playerLines.unshift('This action has no automatic effect: the DM must read its text.');
      dmLines.unshift('no automatic effect, read the text of the action');
    }
    return ActionResolution.parse({
      actorCombatantId: actor.id,
      actorName: actor.name,
      actionName: name,
      mode: spec.mode,
      playerSummary: `${actor.name} uses ${name}. ${playerLines.join(' | ')}`.trim(),
      dmSummary: `${actor.name} · ${name} — ${dmLines.join(' | ')}`.trim(),
      targets,
      costSlot: spec.cost.slot,
      costCount: spec.cost.count,
      // Issue #1921: a bare recharge condition (no explicit X/day max) is a pool of one —
      // effectiveActionUsesMax is the single place that rule lives, so this can't drift
      // from the exhausted-action check in applyInternal.
      usesSpent: effectiveActionUsesMax(spec.uses) > 0 ? 1 : 0,
      spellLevelSpent: spec.uses.spellLevel,
      startsConcentration: spec.uses.concentration,
    });
  }

  /** Issue #426: attribute the human/token actor who committed an action chain. */
  private performedByFrom(user: RequestUser, role: Role): EncounterEventPerformedBy {
    const kind = user.id.startsWith('ai-dm') ? 'ai' : 'human';
    return { userId: auditActor(user), role, kind };
  }

  private targetMetadata(t: ResolvedTarget): EncounterEventMetadata {
    const damageSummary =
      t.damage.length > 0
        ? t.damage.map((d) => `${d.amount} ${d.type || 'untyped'}${d.applied !== 'normal' ? ` (${d.applied})` : ''}`).join(', ')
        : undefined;
    return {
      outcome: t.outcome,
      naturalRoll: t.naturalRoll,
      attackTotal: t.attackTotal,
      escalationDie: t.escalationDie || undefined,
      escalationApplied: t.escalationApplied || undefined,
      escalationPrevented: t.escalationPrevented || undefined,
      saveTotal: t.saveTotal,
      vsValue: t.vsValue,
      saveDc: t.saveDc,
      degree: t.degree ?? undefined,
      damageSummary,
      playerText: t.playerText || undefined,
      dmText: t.dmText || undefined,
    };
  }

  private rulingDetail(t: ResolvedTarget): string {
    if (t.playerText.trim()) return t.playerText.trim();
    if (t.outcome === 'miss') return 'missed';
    if (t.outcome === 'crit') return 'critical hit';
    if (t.outcome === 'hit') return 'hit';
    if (t.outcome === 'success') return 'saved';
    if (t.outcome === 'failure') return 'failed save';
    return t.outcome;
  }

  /** Persist a correlated action chain (issue #426). parentIndex references prior insert positions. */
  private persistActionChain(
    encounter: typeof encounters.$inferSelect,
    round: number,
    actor: typeof combatants.$inferSelect,
    chainId: string,
    performedBy: EncounterEventPerformedBy,
    ruleSystem: string,
    resolution: ActionResolution,
    consequenceLogs: Array<{
      type: 'damage' | 'heal' | 'condition' | 'death' | 'effect' | 'note' | 'resource_changed';
      target?: string;
      targetId?: number;
      detail: string;
    }>,
  ): void {
    type ChainEntry = {
      type: 'damage' | 'heal' | 'condition' | 'death' | 'effect' | 'note' | 'resource_changed' | 'roll';
      phase: EncounterEventPhase;
      target?: string;
      targetId?: number;
      detail: string;
      metadata?: EncounterEventMetadata;
      parentIndex?: number;
    };

    const entries: ChainEntry[] = [
      {
        type: 'note',
        phase: 'declare',
        detail: `used ${resolution.actionName}`,
        metadata: {
          actionName: resolution.actionName,
          mode: resolution.mode,
          playerText: resolution.playerSummary || undefined,
          dmText: resolution.dmSummary || undefined,
          ruleSystem,
        },
      },
    ];

    for (const t of resolution.targets) {
      const rulingIndex = entries.length;
      entries.push({
        type: 'roll',
        phase: 'ruling',
        target: t.name,
        targetId: t.combatantId,
        detail: this.rulingDetail(t),
        parentIndex: 0,
        metadata: { actionName: resolution.actionName, mode: resolution.mode, ruleSystem, ...this.targetMetadata(t) },
      });
      for (const l of consequenceLogs) {
        if (l.targetId !== t.combatantId) continue;
        entries.push({
          type: l.type,
          phase: 'consequence',
          target: l.target,
          targetId: l.targetId,
          detail: l.detail,
          parentIndex: rulingIndex,
          metadata: { actionName: resolution.actionName, mode: resolution.mode },
        });
      }
    }

    if (resolution.costSlot && resolution.costCount > 0) {
      entries.push({
        type: 'resource_changed',
        phase: 'resource',
        detail: `spent ${resolution.costCount} ${resolution.costSlot}`,
        parentIndex: 0,
        metadata: { actionName: resolution.actionName, costSlot: resolution.costSlot, costCount: resolution.costCount, ruleSystem },
      });
    }
    if (resolution.spellLevelSpent > 0) {
      entries.push({
        type: 'resource_changed',
        phase: 'resource',
        detail: `spent level-${resolution.spellLevelSpent} spell slot`,
        parentIndex: 0,
        metadata: { actionName: resolution.actionName, spellLevelSpent: resolution.spellLevelSpent, ruleSystem },
      });
    }

    const insertedIds: number[] = [];
    for (const entry of entries) {
      const parentEventId = entry.parentIndex != null ? (insertedIds[entry.parentIndex] ?? null) : null;
      const row = this.db
        .insert(encounterEvents)
        .values({
          encounterId: encounter.id,
          round,
          type: entry.type,
          actor: actor.name,
          actorId: actor.id,
          target: entry.target ?? null,
          targetId: entry.targetId ?? null,
          detail: entry.detail,
          chainId,
          parentEventId,
          phase: entry.phase,
          performedByJson: JSON.stringify(performedBy),
          metadataJson: entry.metadata && Object.keys(entry.metadata).length > 0 ? JSON.stringify(entry.metadata) : null,
          createdAt: nowIso(),
        })
        .returning()
        .get();
      insertedIds.push(row.id);
    }
  }

  // -------------------------------------------------------------------------
  // Apply (atomic) + undo
  // -------------------------------------------------------------------------

  /**
   * Mint a chain id — the correlation key shared by the pending-resolution row, the apply-chain
   * undo snapshot, and the combat-log entries for one resolve/apply (issues #414, #426, #1449).
   *
   * Issue #1451 review: this is a LOOKUP KEY, not a credential — `apply()` re-authorizes the
   * caller against the chain's stored actor/encounter on every call regardless of who supplies
   * a (real or guessed) chainId, so guessability does not bypass authorization. `randomUUID()`
   * is used anyway as cheap insurance over the previous `Math.random()` suffix.
   */
  private mintChainId(): string {
    return `chain-${randomUUID()}`;
  }

  /** Issue #1451 (review): bound how long an unconsumed preview lives, and how many any one
   *  encounter can accumulate — see {@link sweepStalePendingResolutions}. */
  private static readonly PENDING_RESOLUTION_TTL_MS = 30 * 60 * 1000; // 30 minutes
  private static readonly MAX_PENDING_RESOLUTIONS_PER_ENCOUNTER = 200;

  /**
   * Issue #1451 (review — Devin + Codex P1, then corrected against Devin's follow-up): every
   * resolve used to insert a permanent row that was only ever marked consumed, never deleted or
   * expired — a player who repeatedly previews (and never applies) could grow
   * `action_pending_resolutions` without bound, a real problem for a product whose whole design
   * is one SQLite volume. The first fix bounded EVERY row by age + count uniformly — but that
   * broke the dm-confirmed/player-declares workflow: a player's legitimate declaration, sitting
   * in the table awaiting a DM's `apply()`, is indistinguishable by shape from an abandoned
   * preview, and a DM can legitimately take longer than any fixed TTL to get to their queue. A
   * declaration silently evaporating out from under a player is a worse failure than the disk
   * growth this exists to bound.
   *
   * INVARIANT CHOSEN (state this in review — see the PR body): lifetime now depends on STATE,
   * not just age.
   *  - `awaitingConfirmation = false` (an ordinary preview under automatic policy, disposable and
   *    free to re-derive): TTL-eligible, AND silently evicted by the per-encounter cap — matches
   *    the original fix's reasoning, since re-previewing costs nothing.
   *  - `awaitingConfirmation = true` (a declaration only a LATER, different caller's `apply()`
   *    can ever consume): EXEMPT from the TTL entirely — no age-based expiry, ever. It is still
   *    subject to the SAME per-encounter cap (an unbounded declaration queue reopens the exact
   *    growth vector this whole fix exists to close), but evicting one is AUDITED and never
   *    silent (`encounter.action.declaration_evicted`), mirroring the established, already-loud
   *    pattern `AiDriverService.closeConfirmation` (#1558) uses for the AI driver's own
   *    confirmation queue eviction.
   *
   * A CONSUMED resolution does not rely on either of these — `applyInternal` deletes its row
   * immediately (see the transaction there), so this sweep only ever has abandoned previews and
   * pending declarations left to reclaim.
   */
  private sweepStalePendingResolutions(
    encounter: typeof encounters.$inferSelect,
    incomingAwaitingConfirmation: boolean,
    user: RequestUser,
    role: Role,
  ): void {
    const cutoff = new Date(Date.now() - ActionResolverService.PENDING_RESOLUTION_TTL_MS).toISOString();
    // TTL: ONLY ordinary previews expire by age. A declaration awaiting DM confirmation must
    // survive indefinitely by age alone.
    this.db
      .delete(actionPendingResolutions)
      .where(
        and(
          eq(actionPendingResolutions.encounterId, encounter.id),
          lt(actionPendingResolutions.createdAt, cutoff),
          eq(actionPendingResolutions.awaitingConfirmation, false),
        ),
      )
      .run();

    this.capPendingResolutions(encounter, false, incomingAwaitingConfirmation === false, user, role);
    this.capPendingResolutions(encounter, true, incomingAwaitingConfirmation === true, user, role);
  }

  /**
   * Evict the oldest rows in one (encounter, awaitingConfirmation) partition past the cap.
   * Reserve a slot only for the partition the imminent insert will join; a full other
   * partition is valid and must remain untouched.
   */
  private capPendingResolutions(
    encounter: typeof encounters.$inferSelect,
    awaitingConfirmation: boolean,
    reserveSlotForIncoming: boolean,
    user: RequestUser,
    role: Role,
  ): void {
    const rows = this.db
      .select({
        id: actionPendingResolutions.id,
        actionName: actionPendingResolutions.actionName,
        actorCombatantId: actionPendingResolutions.actorCombatantId,
      })
      .from(actionPendingResolutions)
      .where(
        and(
          eq(actionPendingResolutions.encounterId, encounter.id),
          eq(actionPendingResolutions.awaitingConfirmation, awaitingConfirmation),
        ),
      )
      .orderBy(desc(actionPendingResolutions.createdAt))
      .all();
    const maximumExistingRows = ActionResolverService.MAX_PENDING_RESOLUTIONS_PER_ENCOUNTER - (reserveSlotForIncoming ? 1 : 0);
    if (rows.length <= maximumExistingRows) return;
    const evicted = rows.slice(maximumExistingRows);
    if (evicted.length === 0) return;
    this.db
      .delete(actionPendingResolutions)
      .where(inArray(actionPendingResolutions.id, evicted.map((r) => r.id)))
      .run();
    if (!awaitingConfirmation) return; // an ordinary preview is cheap to re-derive — no audit needed.
    // A DECLARATION never disappears in silence (issue #1451 review) — same treatment #1558
    // gives the AI driver's own confirmation-queue eviction.
    for (const row of evicted) {
      void this.audit
        .log({
          actor: auditActor(user),
          actorRole: role,
          action: 'encounter.action.declaration_evicted',
          entityType: 'encounter',
          entityId: encounter.id,
          campaignId: encounter.campaignId,
          detail: JSON.stringify({
            chainId: row.id,
            actionName: row.actionName,
            actorCombatantId: row.actorCombatantId,
            reason: `encounter reached its ${ActionResolverService.MAX_PENDING_RESOLUTIONS_PER_ENCOUNTER}-declaration cap — never applied`,
          }),
        })
        .catch(() => undefined);
    }
    if (!encounter.hidden) this.events.emit({ type: 'encounter.updated', campaignId: encounter.campaignId, encounterId: encounter.id });
  }

  /**
   * Issue #1451: persist the exact resolution `resolve()` just computed, keyed by `chainId`.
   * This is the ONLY copy `apply()` will ever read back — the request body `/actions/apply`
   * receives later carries nothing but the chain id, so a client cannot smuggle a different
   * `totalDamage`, an injected condition, or an unresolved effect payload into the apply step.
   * Not keyed on `targetsAllow` (unlike `action_apply_chains`): `apply()` re-validates targeting
   * against the CURRENT spec, never a resolve-time snapshot — see `apply()`'s doc comment. The
   * exception is an inline spec (#2275): it is on no sheet, so `apply()` can only check this copy.
   */
  private persistPendingResolution(
    encounter: typeof encounters.$inferSelect,
    actor: typeof combatants.$inferSelect,
    chainId: string,
    resolution: ActionResolution & { inlineSpec?: ActionSpec; look?: PlayerLook },
    actionIndex: number | null,
    actionFingerprint: string | null,
    awaitingConfirmation: boolean,
    turnRound: number,
    turnVersion: number,
  ): void {
    this.db
      .insert(actionPendingResolutions)
      .values({
        id: chainId,
        encounterId: encounter.id,
        campaignId: encounter.campaignId,
        actorCombatantId: actor.id,
        actionName: resolution.actionName,
        actionIndex,
        actionFingerprint,
        awaitingConfirmation,
        turnRound,
        turnVersion,
        resolutionJson: toJsonText(resolution),
        createdAt: nowIso(),
      })
      // A player asked for the same thing again.
      .onConflictDoUpdate({ target: actionPendingResolutions.id, set: { actionIndex, actionFingerprint, resolutionJson: toJsonText(resolution) } })
      .run();
  }

  /** The dice a player has already rolled for this actor in this turn and not used. */
  private playerLook(encounter: typeof encounters.$inferSelect, actorCombatantId: number): (PlayerLook & { chainId: string }) | null {
    const rows = this.db
      .select({ chainId: actionPendingResolutions.id, resolutionJson: actionPendingResolutions.resolutionJson })
      .from(actionPendingResolutions)
      .where(
        and(
          eq(actionPendingResolutions.encounterId, encounter.id),
          eq(actionPendingResolutions.actorCombatantId, actorCombatantId),
          eq(actionPendingResolutions.turnVersion, encounter.turnVersion),
          eq(actionPendingResolutions.awaitingConfirmation, false),
        ),
      )
      .all();
    for (const { chainId, resolutionJson } of rows) {
      const { look } = fromJsonText<{ look?: PlayerLook }>(resolutionJson, {});
      if (look) return { chainId, ...look };
    }
    return null;
  }

  /**
   * Issue #1451: a cheap, deliberately PERMISSIVE upper bound on what a dice expression could
   * ever total, used only to catch a resolution wildly outside anything the action's spec could
   * legitimately roll. Ignores keep/drop reduction and negative modifiers (both only ever LOWER
   * a real roll) so a legitimate result can never trip it — this is a backstop, not a re-derivation.
   *
   * Issue #1451 review (Kilo): a formula this backstop cannot parse returns `Infinity` — NO
   * bound from this term — rather than 0. This is a backstop, not the primary control (the
   * primary control is that `apply()` only ever writes the server's own persisted resolution),
   * so it must fail OPEN on an internal parsing surprise, not silently reject every legitimate
   * damage/heal number for a branch it merely failed to parse.
   */
  private maxDiceExprTotal(expr: string): number {
    if (!expr || !expr.trim()) return 0;
    let terms: ReturnType<typeof parseCompoundDiceExpr>;
    try {
      terms = parseCompoundDiceExpr(expr);
    } catch {
      return Infinity;
    }
    let max = 0;
    for (const t of terms) {
      max += t.kind === 'die' ? t.count * t.sides : Math.max(0, t.value);
    }
    return max;
  }

  /**
   * The maximum damage ONE target's branch could ever take (issue #1451): each part's dice+flat
   * ceiling, times 4 to cover the worst realistic stack of multipliers this resolver can apply —
   * a critical hit doubling the total (the larger of the two supported crit rules,
   * {@link CriticalDamageRule}) AND a vulnerability doubling it again on top. Generous on
   * purpose; it exists to catch an order-of-magnitude-inflated number, not to re-derive the roll.
   */
  private maxBranchDamage(branch: OutcomeBranch): number {
    const partsMax = branch.damage.reduce((sum, p) => sum + this.maxDiceExprTotal(p.formula) + Math.max(0, p.flat), 0);
    return partsMax * 4;
  }

  /** The widest damage/heal/temp-HP bound across every outcome branch this spec declares. */
  private specDamageBounds(spec: ActionSpec): { maxDamage: number; maxHealing: number; maxTempHp: number } {
    let maxDamage = 0;
    let maxHealing = 0;
    let maxTempHp = 0;
    for (const branch of Object.values(spec.outcomes)) {
      if (!branch) continue;
      maxDamage = Math.max(maxDamage, this.maxBranchDamage(branch));
      maxHealing = Math.max(maxHealing, this.maxDiceExprTotal(branch.healing));
      maxTempHp = Math.max(maxTempHp, this.maxDiceExprTotal(branch.tempHp));
    }
    return { maxDamage, maxHealing, maxTempHp };
  }

  /**
   * Issue #1451 cheap backstop: bound every target's damage/healing/temp-HP against what this
   * action's OWN dice spec could ever roll, on BOTH the player and the DM path — even though
   * (after this fix) the resolution being applied is always the server's own, never a
   * client-echoed one. Defense in depth against a bug in that round trip, not the primary gate.
   */
  private assertResolutionWithinSpecBounds(spec: ActionSpec, resolution: ActionResolution): void {
    const { maxDamage, maxHealing, maxTempHp } = this.specDamageBounds(spec);
    for (const t of resolution.targets) {
      if (t.totalDamage > maxDamage) {
        throw new BadRequestException(
          `"${resolution.actionName}" cannot deal ${t.totalDamage} damage — its dice spec bounds a single target's damage at ${maxDamage}.`,
        );
      }
      if (t.healing > maxHealing) {
        throw new BadRequestException(
          `"${resolution.actionName}" cannot heal ${t.healing} — its dice spec bounds healing at ${maxHealing}.`,
        );
      }
      if (t.tempHp > maxTempHp) {
        throw new BadRequestException(
          `"${resolution.actionName}" cannot grant ${t.tempHp} temp HP — its dice spec bounds it at ${maxTempHp}.`,
        );
      }
    }
  }

  /** Audit a rejected apply attempt (issue #1451) — mirrors auditRejectedUndo (issue #1449). */
  private auditRejectedApply(
    encounter: typeof encounters.$inferSelect,
    chainId: string,
    user: RequestUser,
    role: Role,
    reason: string,
  ): void {
    void this.audit
      .log({
        actor: auditActor(user),
        actorRole: role,
        action: 'encounter.action.apply_rejected',
        entityType: 'encounter',
        entityId: encounter.id,
        campaignId: encounter.campaignId,
        detail: JSON.stringify({ reason, chainId }),
      })
      .catch(() => undefined);
  }

  /**
   * Transition an otherwise-disposable preview into a pending human decision when the AI driver
   * queues `apply_action` for collaborative confirmation. This is deliberately a transition on
   * the persisted chain, rather than a guess based on the AI seat's `canApply`: collaborative
   * handoff defers the write even when that seat has automatic-policy authority. Returns the
   * server-derived `actionName`/`actorCombatantId` used by the confirmation prompt, never any
   * caller-provided display fields. Returns null for an unknown or cross-encounter chain. This
   * cannot authorize or determine WHAT gets applied: `apply()` exclusively re-reads this same
   * row for that purpose.
   */
  retainPendingChainForConfirmation(
    encounterId: number,
    chainId: string,
    user: RequestUser,
    role: Role,
  ): { actionName: string; actorCombatantId: number; promoted: boolean } | null {
    const pending = this.db
      .select({
        encounterId: actionPendingResolutions.encounterId,
        actionName: actionPendingResolutions.actionName,
        actorCombatantId: actionPendingResolutions.actorCombatantId,
        awaitingConfirmation: actionPendingResolutions.awaitingConfirmation,
      })
      .from(actionPendingResolutions)
      .where(eq(actionPendingResolutions.id, chainId))
      .get();
    if (!pending || pending.encounterId !== encounterId) return null;

    // A collaborative confirmation promotes an existing disposable preview into the declaration
    // partition. That is an incoming declaration just as much as resolve() creating one is, so
    // reserve capacity before the transition rather than letting confirmations grow past the cap.
    if (!pending.awaitingConfirmation) {
      this.capPendingResolutions(this.encounterRowOrThrow(encounterId), true, true, user, role);
    }
    this.db
      .update(actionPendingResolutions)
      .set({ awaitingConfirmation: true })
      .where(and(eq(actionPendingResolutions.id, chainId), eq(actionPendingResolutions.encounterId, encounterId)))
      .run();
    return {
      actionName: pending.actionName,
      actorCombatantId: pending.actorCombatantId,
      // Only the transition made for this confirmation is reversible when the confirmation
      // disappears. A player declaration already awaiting a DM must remain retained.
      promoted: !pending.awaitingConfirmation,
    };
  }

  /**
   * What a DM has to know about a stored result before approving it (#2275). The summary names the
   * creatures as they were read for the roll, so it is for DMs only. Null when nothing is stored
   * under this id (never rolled, expired, or already applied). `problem` says why there is no point
   * in asking the DM.
   */
  reviewPendingResolution(
    encounterId: number,
    chainId: string,
    waiting: WaitingChanges,
  ): { summary: string; fits: ActionResultTurn; problem: string | null } | null {
    const pending = this.pendingResolution(encounterId, chainId);
    if (!pending) return null;
    const encounter = this.encounterRowOrThrow(encounterId);
    const { resolution } = pending;
    const fits: ActionResultTurn = {
      rolledIn: { status: encounter.status, round: encounter.round, turnPhase: encounter.turnPhase, currentCombatantId: encounter.currentCombatantId },
      nextTurnRound: this.nextTurnRound(encounter, resolution.actorCombatantId),
      afterWaitingTurns: waiting.turnChanges > 0 ? encounter.turnVersion + waiting.turnChanges : null,
    };
    const problem = encounter.deletedAt
      ? 'This fight has been deleted.'
      : encounter.endedAt && pending.row.createdAt <= encounter.endedAt
        ? 'The fight has ended since this was rolled.'
        : pending.row.turnVersion !== encounter.turnVersion
          ? 'This result was rolled on an earlier turn. If the action should still happen, call resolve_action again.'
          : (this.whyResultNoLongerFits({ encounterId, chainId, fits }) ?? this.whyNotPayable(encounter, pending, waiting));
    return { summary: this.resultInWords(resolution, (_id, name) => name), fits, problem };
  }

  /**
   * The same summary with everybody as they are called now (#2371), or null when nothing is stored.
   * The number and hit points tell two with the same name apart. For DMs only.
   */
  currentSummary(encounterId: number, chainId: string): string | null {
    const pending = this.pendingResolution(encounterId, chainId);
    if (!pending) return null;
    const fighters = this.db.select().from(combatants).where(eq(combatants.encounterId, encounterId)).all();
    return this.resultInWords(pending.resolution, (id, name) => {
      const who = fighters.find((c) => c.id === id);
      if (!who) return `${name} (#${id}, no longer in this fight)`;
      return fighters.some((c) => c !== who && c.name === who.name) ? `${who.name} (#${id}, HP ${who.hpCurrent} of ${who.hpMax})` : who.name;
    });
  }

  /** A stored result in words for a DM. `nameOf` gets the number and the name from the roll. */
  private resultInWords(resolution: ActionResolution, nameOf: (combatantId: number, name: string) => string): string {
    const { actorCombatantId, actorName, dmSummary, targets } = resolution;
    // `dmSummary` starts with the actor and ends with the targets; what is between names nobody.
    const rolledLines = targets.map((t) => `${t.name}: ${t.dmText}`).join(' | ').trimEnd();
    const lines = targets.map((t) => `${nameOf(t.combatantId, t.name)}: ${t.dmText}`).join(' | ').trimEnd();
    return [
      nameOf(actorCombatantId, actorName) + dmSummary.slice(actorName.length, dmSummary.length - rolledLines.length) + lines,
      ...targets.flatMap((t) =>
        t.effects.filter((e) => e.ongoingDamage > 0).map((e) => `${nameOf(t.combatantId, t.name)}: ${e.ongoingDamage} ongoing damage`),
      ),
      ...(resolution.spellLevelSpent > 0 ? [`uses a level ${resolution.spellLevelSpent} spell slot`] : []),
      ...(resolution.startsConcentration ? ['starts concentration'] : []),
    ].join('; ');
  }

  /** The round of a creature's next turn; null on its own turn and outside a fight. */
  private nextTurnRound(encounter: typeof encounters.$inferSelect, combatantId: number): number | null {
    if (encounter.status === 'preparing') return 1;
    if (encounter.status !== 'running' || encounter.currentCombatantId === combatantId) return null;
    const adapter = this.adapterForCampaign(encounter.campaignId);
    const rows = this.db.select().from(combatants).where(eq(combatants.encounterId, encounter.id)).all();
    const order = sortCombatants(rows, 'running', (a, b) => adapter.initiativeTiebreak(a, b)).map((row) => row.id);
    // A lair action comes just before the turn of the creature it hands over to.
    const nextUp = encounter.turnPhase === 'lair'
      ? order.indexOf(encounter.lairResumeCombatantId ?? -1)
      : order.indexOf(encounter.currentCombatantId ?? -1) + 1;
    return order.indexOf(combatantId) >= nextUp ? encounter.round : encounter.round + 1;
  }

  /**
   * Why the actor certainly cannot pay for a stored result once everything that already waits is
   * approved, or null when it can or when that is not certain. This plans the waiting changes on a
   * copy and then asks the same checks that `apply()` makes, which stay the binding ones.
   */
  private whyNotPayable(encounter: typeof encounters.$inferSelect, pending: PendingResolution, waiting: WaitingChanges): string | null {
    // A waiting change of turn gives actions back too, and to whom depends on what the DM approves.
    if (waiting.mayRestore || waiting.turnChanges > 0) return null;
    const { row, resolution } = pending;
    const actor = this.combatantRowOrThrow(encounter.id, row.actorCombatantId);
    const adapter = this.adapterForCampaign(encounter.campaignId);
    const costOf = (slot: string) => this.resolveActionEconomyCost(actor, adapter, slot);
    const undone = this.db
      .select()
      .from(actionApplyChains)
      .where(and(inArray(actionApplyChains.id, waiting.undoneChainIds), eq(actionApplyChains.actorCombatantId, actor.id), isNull(actionApplyChains.undoneAt)))
      .all();
    const others = waiting.results
      .filter((other) => other.encounterId === encounter.id && this.turnFits(encounter, actor.id, other.fits))
      .flatMap((other) => this.pendingResolution(other.encounterId, other.chainId) ?? [])
      .filter((other) => other.row.actorCombatantId === actor.id);

    let advice = '';
    try {
      const { spec, usesKey } = this.currentSpec(actor, pending, encounter.campaignId);
      if (others.length > 0) {
        advice = ' This counts what already waits for the DM. If this replaces an action that still waits, ask the DM to reject that one first.';
      }
      let turnState = CombatantTurnState.parse(fromJsonText<unknown>(actor.turnState, null) ?? {});
      const spentUses = fromJsonText<Record<string, { spent?: number }>>(actor.actionUses, {});
      // An action may be rolled ahead of the actor's own turn, which starts with new actions and may
      // recharge others. Reactions and legendary actions are for the turns of others, so what is used
      // counts.
      if (encounter.currentCombatantId !== actor.id && !['reaction', 'legendary'].includes(costOf(resolution.costSlot).kind)) {
        turnState = resetTurnStateForStart(turnState);
        if (usesKey && parseRechargeRange(spec.uses.recharge)) delete spentUses[usesKey];
      }

      for (const chain of undone) this.refundActionEconomyCost(turnState, costOf(chain.costSlot), chain.costCount);
      for (const other of others) this.spendActionEconomyCost(turnState, costOf(other.resolution.costSlot), other.resolution.costCount);
      const sum = (amounts: number[]): number => amounts.reduce((total, amount) => total + amount, 0);
      if (usesKey) {
        const left = Math.max(0, (spentUses[usesKey]?.spent ?? 0) - sum(undone.filter((c) => c.usesKey === usesKey).map((c) => c.usesSpent)));
        const planned = others.filter((o) => o.row.actionFingerprint === row.actionFingerprint).map((o) => o.resolution.usesSpent);
        spentUses[usesKey] = { spent: left + sum(planned) };
      }
      this.assertCanPay(actor, adapter, resolution, { key: usesKey, max: effectiveActionUsesMax(spec.uses), label: describeActionUses(spec.uses) }, turnState, spentUses);

      const level = resolution.spellLevelSpent;
      const character = this.linkedCharacter(actor);
      if (level > 0 && character) {
        const planned = others.filter((o) => o.resolution.spellLevelSpent === level).length - undone.filter((c) => c.spellLevelSpent === level).length;
        this.spendSpellSlots(character, level, 1 + planned);
      }
      return null;
    } catch (err) {
      if (!(err instanceof HttpException)) throw err;
      return `${err.message}${advice}`;
    }
  }

  /**
   * Why a stored result no longer fits the fight, in words for a DM, or null when it does (#2275).
   *
   * Changed hit points are not a reason: the damage is a difference, and several waiting hits may
   * well be on the same target. The turn is one, because the action would be paid for on the wrong
   * turn. `apply()` checks the rest (costs, uses, edited actions).
   */
  whyResultNoLongerFits({ encounterId, chainId, fits }: WaitingActionResult): string | null {
    const pending = this.pendingResolution(encounterId, chainId);
    if (!pending) return null;
    const { resolution } = pending;
    const encounter = this.encounterRowOrThrow(encounterId);
    if (!this.turnFits(encounter, resolution.actorCombatantId, fits)) {
      return encounter.status === 'ended' ? 'the fight has ended since this was rolled.' : 'the turn has changed since this was rolled.';
    }

    const rows = this.db.select().from(combatants).where(eq(combatants.encounterId, encounterId)).all();
    const involved = [{ combatantId: resolution.actorCombatantId, name: resolution.actorName }, ...resolution.targets];
    const gone = involved.find((who) => !rows.some((row) => row.id === who.combatantId));
    if (gone) return `${gone.name} is no longer in this fight.`;
    if (resolution.mode !== 'attack') return null;
    const adapter = this.adapterForCampaign(encounter.campaignId);
    for (const target of resolution.targets) {
      const row = rows.find((r) => r.id === target.combatantId)!;
      const ac = (target.vsEac ? this.targetEac(row) : null) ?? this.targetDefenseValue(row, adapter);
      if (ac !== target.vsValue) {
        return `the armor class of ${target.name} is now ${ac ?? 'unknown'}, and this was rolled against ${target.vsValue}.`;
      }
    }
    return null;
  }

  /**
   * A result fits the turn it was rolled in, the actor's next turn when it was rolled ahead, and the
   * turn that begins once the turn changes that waited before it are approved.
   */
  private turnFits(now: typeof encounters.$inferSelect, actorCombatantId: number, fits: ActionResultTurn): boolean {
    const { rolledIn } = fits;
    if (
      now.status === rolledIn.status &&
      now.round === rolledIn.round &&
      now.turnPhase === rolledIn.turnPhase &&
      now.currentCombatantId === rolledIn.currentCombatantId
    ) {
      return true;
    }
    if (now.status !== 'running') return false;
    const nextTurn = now.turnPhase === 'combatant' && now.currentCombatantId === actorCombatantId && now.round === fits.nextTurnRound;
    return nextTurn || now.turnVersion === fits.afterWaitingTurns;
  }

  private pendingResolution(encounterId: number, chainId: string): PendingResolution | null {
    const row = this.db
      .select()
      .from(actionPendingResolutions)
      .where(and(eq(actionPendingResolutions.id, chainId), eq(actionPendingResolutions.encounterId, encounterId)))
      .get();
    return row ? readPendingResolution(row) : null;
  }

  /** The action of a stored result as it is now, on the actor's sheet or, when it is on none, as it was sent. */
  private currentSpec(actor: typeof combatants.$inferSelect, { row, inlineSpec }: PendingResolution, campaignId: number) {
    return this.resolveSpec(actor, {
      actorCombatantId: row.actorCombatantId,
      actionName: row.actionName,
      // `actionName` is not unique on character sheets. Persisting the selected index keeps
      // this current-spec validation paired with the exact action previewed by resolve().
      ...(row.actionIndex !== null ? { actionIndex: row.actionIndex } : {}),
      ...(inlineSpec ? { spec: inlineSpec } : {}),
      targetIds: [],
      commit: false,
    }, campaignId);
  }

  /** The slots left after a spend; throws when there are too few. */
  private spendSpellSlots(character: Pick<typeof characters.$inferSelect, 'spellSlots'>, level: number, count: number): SpellSlotMap {
    const outcome = applySpellSlotDelta(fromJsonText<SpellSlotMap>(character.spellSlots, {}), level, count);
    if (outcome.ok) return outcome.slots;
    // Same shape `patchSpellSlots` throws (#1570): `code`/`message` plus `remaining`
    // and `max` so the caller — an AI Driver as often as a human — can self-correct
    // (cast at a different level, or take a rest) instead of retrying blind.
    throw new BadRequestException({
      code: outcome.reason,
      message: outcome.message,
      level: outcome.level,
      remaining: outcome.remaining,
      max: outcome.max,
    });
  }

  /** Throws when the actor has too few actions (#1637) or uses (#1921) left for a resolution. */
  private assertCanPay(
    actor: typeof combatants.$inferSelect,
    adapter: RuleSystemAdapter,
    resolution: ActionResolution,
    usesSpend: ActionUsesSpend,
    turnState: CombatantTurnState,
    spentUses: Record<string, { spent?: number }>,
  ): void {
    if (resolution.costSlot && resolution.costCount > 0) {
      const actionEconomyCost = this.resolveActionEconomyCost(actor, adapter, resolution.costSlot);
      const usedBefore = this.turnStateUsageForCost(turnState, actionEconomyCost);
      const max = actionEconomyCost.max;
      // `max === null`: an unrecognised slot key — see resolveActionEconomyCost's doc comment
      // for why that is deliberately NOT bounded rather than guessed at.
      if (max !== null && usedBefore + resolution.costCount > max) {
        const remaining = Math.max(0, max - usedBefore);
        // Same shape #1570/#1571 introduced for spell slots (`code`/`message` plus
        // `remaining`/`max`) so the caller — an AI Driver as often as a human — can
        // self-correct (a different action, or a new turn) instead of retrying blind.
        throw new BadRequestException({
          code: 'action_economy_exhausted',
          message:
            `"${resolution.actionName}" costs ${resolution.costCount} ${resolution.costSlot}` +
            `, but only ${remaining} of ${max} remain this turn.`,
          slot: actionEconomyCost.slot,
          remaining,
          max,
        });
      }
    }
    if (usesSpend.key && resolution.usesSpent > 0) {
      const spentBefore = spentUses[usesSpend.key]?.spent ?? 0;
      if (spentBefore + resolution.usesSpent > usesSpend.max) {
        throw new BadRequestException({
          code: 'action_uses_exhausted',
          message:
            `"${resolution.actionName}" has no uses remaining` +
            `${usesSpend.label ? ` (${usesSpend.label})` : ''}.`,
          remaining: Math.max(0, usesSpend.max - spentBefore),
          max: usesSpend.max,
        });
      }
    }
  }

  /** Whether an applied action has since been undone, by anyone (#2232). */
  isChainUndone(chainId: string): boolean {
    const row = this.db
      .select({ undoneAt: actionApplyChains.undoneAt })
      .from(actionApplyChains)
      .where(eq(actionApplyChains.id, chainId))
      .get();
    return row?.undoneAt != null;
  }

  /** Release the temporary TTL exemption created for a collaborative AI confirmation. */
  releasePendingChainForConfirmation(encounterId: number, chainId: string): void {
    this.db
      .update(actionPendingResolutions)
      .set({ awaitingConfirmation: false })
      .where(and(eq(actionPendingResolutions.id, chainId), eq(actionPendingResolutions.encounterId, encounterId)))
      .run();
  }

  /**
   * Apply a previously resolved action chain (issue #414 confirm path). `chainId` is a LOOKUP
   * KEY, not a source of truth (issue #1451): the resolution applied is always the exact one
   * `resolve()` computed and persisted server-side (`action_pending_resolutions`), never
   * anything the request body carries. Before this fix, `apply()` took the full
   * `ActionResolution` from the client and wrote its `totalDamage`/`healing`/`effects` verbatim
   * — trusting the applier was "safe" because a DM can already set arbitrary HP, which is false
   * for the player who can also reach this route under an automatic policy. Now a player cannot
   * inflate damage, alter a per-target delta, or inject a condition/effect never in the resolved
   * spec: none of that is read from anywhere the caller can influence. The applier must still be
   * the DM, or the actor's owning player under an automatic policy.
   *
   * `req` carries `chainId` ONLY (issue #1451 review, second pass) — an earlier revision also
   * accepted optional caller-supplied `actionName`/`actorCombatantId` for a DM confirmation
   * prompt under collaborative handoff (#1051), but that let a caller label a damaging chain
   * with a harmless-looking action/actor and obtain approval under a false summary; the
   * confirmation now derives its label server-side instead — see
   * {@link ActionResolverService.retainPendingChainForConfirmation}.
   *
   * Issue #1451 review: the actual single-use claim happens inside `applyInternal`'s
   * transaction (a conditional delete, mirroring `undo()`'s `action_apply_chains.undone_at`
   * guard from #1449) — a concurrent second apply for this chainId either loses the lookup
   * below (already deleted) or loses that transactional claim, never both writing state.
   */
  apply(encounterId: number, req: ActionApplyRequest, user: RequestUser, role: Role): { undoToken: ActionUndoToken } {
    const encounter = this.encounterRowOrThrow(encounterId);

    const pending = this.db.select().from(actionPendingResolutions).where(eq(actionPendingResolutions.id, req.chainId)).get();
    if (!pending) {
      // Issue #1474: check if this resolution was already applied (idempotency key / double-submit guard).
      const existingChain = this.db.select().from(actionApplyChains).where(eq(actionApplyChains.id, req.chainId)).get();
      if (existingChain) {
        if (existingChain.undoneAt !== null) {
          this.auditRejectedApply(encounter, req.chainId, user, role, 'already_undone_chain');
          throw new BadRequestException('This resolution is unknown or has already been applied.');
        }
        if (existingChain.encounterId !== encounterId) {
          this.auditRejectedApply(encounter, req.chainId, user, role, 'cross_encounter_chain');
          throw new BadRequestException('This chain belongs to a different encounter.');
        }
        const actor = this.combatantRowOrThrow(encounterId, existingChain.actorCombatantId);
        const isDm = role === 'dm';
        if (!isDm) {
          if (role === 'viewer') {
            this.auditRejectedApply(encounter, req.chainId, user, role, 'viewer_cannot_apply');
            throw new ForbiddenException('Viewers may not apply actions.');
          }
          if (existingChain.appliedByUserId !== null && existingChain.appliedByUserId !== user.id) {
            this.auditRejectedApply(encounter, req.chainId, user, role, 'not_original_applier');
            throw new ForbiddenException('Only the original applier or a DM may replay an action resolution.');
          }
          if (!this.isCombatantControlledBy(actor, user, role)) {
            this.auditRejectedApply(encounter, req.chainId, user, role, 'not_actor_owner');
            throw new ForbiddenException('Only the DM or controlling player may apply an action.');
          }
          if (!this.policyFor(encounter.campaignId, actor, user, role).canApply) {
            this.auditRejectedApply(encounter, req.chainId, user, role, 'declaration_only_policy');
            throw new ForbiddenException('Under this campaign policy, players may only declare actions for DM confirmation.');
          }
        }
        const undoToken = ActionUndoToken.parse({
          encounterId: existingChain.encounterId,
          actorCombatantId: existingChain.actorCombatantId,
          actionName: existingChain.actionName,
          chainId: existingChain.id,
          targets: fromJsonText<ActionUndoTarget[]>(existingChain.targetsJson, []),
          costSlot: existingChain.costSlot,
          costCount: existingChain.costCount,
          spellLevelSpent: existingChain.spellLevelSpent,
          concentrationBefore: existingChain.concentrationBefore,
          pendingConcentrationChecksBefore: fromJsonText<PendingConcentrationCheck[]>(existingChain.pendingConcentrationChecksBeforeJson, []),
          startedConcentration: existingChain.startedConcentration,
        });
        return { undoToken: this.undoTokenFor(undoToken, encounter, user, role) };
      }

      this.auditRejectedApply(encounter, req.chainId, user, role, 'unknown_or_consumed_chain');
      throw new BadRequestException('This resolution is unknown or has already been applied.');
    }

    // #599: applying a resolution writes damage, conditions, and death saves to the board. That
    // is play advancing, and it is precisely what someone raising an X-Card mid-swing is asking
    // to stop. `resolve` (the preview) stays open — computing a number nobody has committed is
    // harmless, and blocking it would only hide from the table what was about to happen.
    this.safety?.assertNotHeld(encounter.campaignId);
    if (pending.encounterId !== encounterId) {
      this.auditRejectedApply(encounter, req.chainId, user, role, 'cross_encounter_chain');
      throw new BadRequestException('This chain belongs to a different encounter.');
    }

    const stored = readPendingResolution(pending);
    const { resolution } = stored;
    const actor = this.combatantRowOrThrow(encounterId, pending.actorCombatantId);
    const isDm = role === 'dm';
    if (!isDm) {
      if (!this.isCombatantControlledBy(actor, user, role)) {
        this.auditRejectedApply(encounter, req.chainId, user, role, 'not_actor_owner');
        throw new ForbiddenException('Only the DM or controlling player may apply an action.');
      }
      if (!this.isPlayerActiveTurn(encounter, actor, role)) {
        this.auditRejectedApply(encounter, req.chainId, user, role, 'not_active_turn');
        throw new ForbiddenException('Players may only resolve or apply actions on their active turn.');
      }
      const { canApply } = this.policyFor(encounter.campaignId, actor, user, role);
      if (!canApply) {
        this.auditRejectedApply(encounter, req.chainId, user, role, 'policy_forbids');
        throw new ForbiddenException('This campaign requires the DM to apply action consequences.');
      }
    }
    if (pending.actionFingerprint === null) {
      this.auditRejectedApply(encounter, req.chainId, user, role, 'legacy_action_without_fingerprint');
      throw new BadRequestException('This resolution was created before action identity verification; resolve the action again.');
    }

    // Issue #1451 review (Codex): validate against the CURRENT spec's targeting rule AND target
    // count, never a resolve-time snapshot — an action edited between preview and apply (e.g.
    // restricted to `self`, or to fewer targets) must not still apply its OLD, wider targeting.
    // This mirrors exactly what the pre-#1451 `apply()` already did; `action_pending_resolutions`
    // does not persist `targetsAllow` at all (unlike `action_apply_chains`, which UNDO
    // deliberately snapshots — undo restores a thing that already happened under the old rule).
    const { spec, actionFingerprint: currentActionFingerprint, usesKey } = this.currentSpec(actor, stored, encounter.campaignId);
    if (spec.targets.count > 0 && resolution.targets.length > spec.targets.count) {
      this.auditRejectedApply(encounter, req.chainId, user, role, 'target_count_narrowed');
      throw new BadRequestException(
        `"${resolution.actionName}" now targets at most ${spec.targets.count}, but this resolution has ${resolution.targets.length}.`,
      );
    }
    for (const t of resolution.targets) {
      const target = this.combatantRowOrThrow(encounterId, t.combatantId);
      this.assertTargetAllowed(spec.targets.allow, actor, target, resolution.actionName);
    }
    this.assertResolutionWithinSpecBounds(spec, resolution);
    if (pending.actionIndex !== null && currentActionFingerprint !== pending.actionFingerprint) {
      this.auditRejectedApply(encounter, req.chainId, user, role, 'action_changed_or_moved');
      throw new BadRequestException(`Action "${pending.actionName}" changed or moved before it could be applied.`);
    }

    const undoToken = this.applyInternal(
      encounter,
      resolution,
      actor,
      user,
      role,
      spec.targets.allow,
      pending.id,
      pending.turnRound,
      pending.turnVersion,
      { key: usesKey, max: effectiveActionUsesMax(spec.uses), label: describeActionUses(spec.uses) },
    );
    return { undoToken: this.undoTokenFor(undoToken, encounter, user, role) };
  }

  /**
   * An undo token as this caller may read it. `undo()` only needs its chain id, so for a non-DM it
   * leaves out every target whose hit points their view of the fight does not show, and the turn
   * state, which holds concentration saves a creature still owes (#606).
   */
  private undoTokenFor(token: ActionUndoToken, encounter: typeof encounters.$inferSelect, user: RequestUser, role: Role): ActionUndoToken {
    if (role === 'dm') return token;
    const shown = this.db
      .select({ id: combatants.id, kind: combatants.kind, controllerUserId: combatants.controllerUserId })
      .from(combatants)
      .where(eq(combatants.encounterId, encounter.id))
      .all()
      .filter((c) => showsExactHp({ ...c, kind: c.kind as CombatantKind }, encounter.monsterHpDisplay as MonsterHpDisplay, user.id))
      .map((c) => c.id);
    return {
      ...token,
      targets: token.targets.filter((t) => shown.includes(t.combatantId)).map((t) => ({ ...t, turnStateBeforeJson: undefined })),
      pendingConcentrationChecksBefore: [],
    };
  }

  /** The atomic core: write every target's consequences + the actor's costs in ONE transaction. */
  private applyInternal(
    encounter: typeof encounters.$inferSelect,
    resolution: ActionResolution,
    actor: typeof combatants.$inferSelect,
    user: RequestUser,
    role: Role,
    /**
     * Issue #1449: the spec's target-allow rule at apply time, persisted alongside the chain
     * snapshot so `undo()` can re-run `assertTargetAllowed` without having to re-resolve the
     * action (which may no longer exist on the sheet by the time undo runs).
     */
    targetsAllow: ActionTargetAllow,
    /**
     * Issue #1451: the SAME chain id `resolve()` minted for this resolution's
     * `action_pending_resolutions` row — reused here (rather than minting a fresh one) so one
     * id correlates the pending resolution, the apply-chain undo snapshot, and the combat-log
     * entries for a single resolve/apply. Claimed (marked consumed) inside this transaction.
     */
    chainId: string,
    /** The resolve-time round stored with the opaque pending chain, never client input. */
    turnRound: number,
    /** Monotonic server-owned turn version, invalidated by advance and undo. */
    turnVersion: number,
    /**
     * Issue #1921: the actor's limited-use/recharge spend for THIS action, resolved from the
     * CURRENT spec by the caller (mirroring how `targetsAllow` above is always the current
     * spec's, never a resolve-time snapshot). `key` is null for an untracked (at-will or
     * ad-hoc) action, in which case no spend is validated or written.
     */
    usesSpend: ActionUsesSpend,
  ): ActionUndoToken {
    const performedBy = this.performedByFrom(user, role);
    const adapter = this.adapterForCampaign(encounter.campaignId);
    const ruleSystem = adapter.id;
    const undoTargets: StoredUndoTarget[] = [];
    let concentrationBefore: string | null = null;
    let pendingConcentrationChecksBefore: PendingConcentrationCheck[] = [];
    let actorConcentrationTouched = false;
    // Issue #1921: the exact spend this apply wrote (or null/0 when the action is untracked),
    // persisted onto the action_apply_chains row so undo() can refund precisely this amount
    // without re-deriving it from a possibly-since-edited action spec.
    let appliedUsesKey: string | null = null;
    let appliedUsesSpentDelta = 0;
    const consequenceLogs: Array<{ type: 'damage' | 'heal' | 'condition' | 'death' | 'effect' | 'note' | 'resource_changed'; target?: string; targetId?: number; detail: string }> = [];
    let committedEncounter = encounter;
    // Issue #1902 rework (round 19, codex P2): set true only when this specific apply
    // ACTUALLY mirrored something onto a linked character sheet (HP/condition or a
    // spell-slot spend) — most actions (a monster-only fight, a roll with no
    // consequence) touch no sheet at all, so the emitted `encounter.updated` should not
    // claim one and trigger every client's `campaignCharacters` refetch for nothing.
    let sheetMirrored = false;

    const earlyToken = this.db.transaction((tx) => {
      // Issue #1451 review (Kilo, MUST FIX): claim the pending resolution FIRST, atomically,
      // inside this transaction — not via a pre-transaction `SELECT` + `consumedAt` flag, which
      // is a TOCTOU: two concurrent `apply()` calls for the same chainId could both observe an
      // unconsumed row before either transaction committed, and both go on to write damage.
      // Deleting the row IS the claim (there is no separate `consumedAt` column to race on): a
      // concurrent second apply either already lost the pre-transaction lookup in `apply()`
      // (row gone) or loses THIS delete (0 rows affected) and rolls back before touching any
      // combatant state — mirrors `undo()`'s `action_apply_chains.undone_at` conditional-update
      // guard (#1449) exactly, just via delete instead of a flag (issue #1451's growth-bound
      // fix also wants the row gone once consumed, not kept forever).
      const claimed = tx.delete(actionPendingResolutions).where(eq(actionPendingResolutions.id, chainId)).run();
      if (claimed.changes === 0) {
        // Issue #1474: If a concurrent apply request claimed and completed this resolution,
        // return the existing apply chain idempotently instead of failing or double-applying.
        const existingChain = tx.select().from(actionApplyChains).where(eq(actionApplyChains.id, chainId)).get();
        if (existingChain && existingChain.undoneAt === null) {
          return ActionUndoToken.parse({
            encounterId: existingChain.encounterId,
            actorCombatantId: existingChain.actorCombatantId,
            actionName: existingChain.actionName,
            chainId: existingChain.id,
            targets: fromJsonText<ActionUndoTarget[]>(existingChain.targetsJson, []),
            costSlot: existingChain.costSlot,
            costCount: existingChain.costCount,
            spellLevelSpent: existingChain.spellLevelSpent,
            concentrationBefore: existingChain.concentrationBefore,
            pendingConcentrationChecksBefore: fromJsonText<PendingConcentrationCheck[]>(existingChain.pendingConcentrationChecksBeforeJson, []),
            startedConcentration: existingChain.startedConcentration,
          });
        }
        throw new BadRequestException('This resolution is unknown or has already been applied.');
      }

      // The outer authorize check improves feedback for previews, but cannot authorize a
      // write: another request can advance the encounter between that check and this
      // transaction. Re-read the turn inside the transaction before any consequence or
      // resource mutation so a stale player action is atomically rejected.
      const liveEncounter = tx.select().from(encounters).where(eq(encounters.id, encounter.id)).get();
      if (!liveEncounter) throw new NotFoundException(`Encounter ${encounter.id} not found.`);
      if (role !== 'dm' && (turnRound !== liveEncounter.round || turnVersion !== liveEncounter.turnVersion)) {
        // Defer this durable, best-effort write until after the transaction rolls back.
        // Writing it on the same handle while the transaction is open would make the
        // audit row part of the rollback instead of recording the rejected attempt.
        queueMicrotask(() => this.auditRejectedApply(encounter, chainId, user, role, turnRound !== liveEncounter.round ? 'stale_preview_round' : 'stale_preview_turn_version'));
        throw new ForbiddenException('Action preview is from a previous turn.');
      }
      if (!this.isPlayerActiveTurn(liveEncounter, actor, role)) {
        queueMicrotask(() => this.auditRejectedApply(encounter, chainId, user, role, 'not_active_turn'));
        throw new ForbiddenException('Players may only resolve or apply actions on their active turn.');
      }
      committedEncounter = liveEncounter;

      // #1571 — VALIDATE THE SPELL SLOT SPEND FIRST, before any target consequence (damage,
      // saves, conditions) is written. `patchSpellSlots` (the standalone spend path, #1039)
      // fails loudly on overspend instead of silently clamping; this used to be a second,
      // looser copy of that rule — `Math.min(slot.max, used + 1)` — which let a caster at
      // `used === max` "cast" for free, with nothing reporting the slot was never paid for.
      // Routing through the same `applySpellSlotDelta` this transaction now calls means a
      // future change to the overspend policy cannot land on one path and miss the other.
      //
      // Deciding this validates HERE, ahead of the target loop below, rather than deducting
      // at the bottom and unwinding on failure: unwinding already-written HP/condition/death
      // state is the more fragile design, and it leaves a partial-application window between
      // "damage landed" and "the cast turned out to be unpayable". Failing before any of that
      // is written keeps the transaction simple and gives the caller (frequently the AI
      // Driver) a clean retry — nothing here to undo.
      let spellSlotSpend: { characterId: number; slots: SpellSlotMap; priorUpdatedAt: string } | null = null;
      if (resolution.spellLevelSpent > 0 && actor.characterId !== null) {
        const character = tx.select().from(characters).where(eq(characters.id, actor.characterId)).get();
        if (character) {
          const slots = this.spendSpellSlots(character, resolution.spellLevelSpent, 1);
          // `priorUpdatedAt` carried to the write site below (issue #1902 rework, round 10)
          // so that write can advance the character's CAS token monotonically via
          // `nextUpdatedAt`, matching `patchSpellSlots`/`restParty` — this read is already
          // transaction-scoped (`tx.select`), so there's no separate re-read to add.
          spellSlotSpend = { characterId: actor.characterId, slots, priorUpdatedAt: character.updatedAt };
        }
      }

      // Snapshot concentration BEFORE any target consequences. The actor can target itself,
      // and target processing may enqueue a check for this very action; that generated check
      // is not part of the pre-apply state an undo must restore.
      const actorBeforeTargets = tx
        .select({ turnState: combatants.turnState, actionUses: combatants.actionUses })
        .from(combatants)
        .where(eq(combatants.id, actor.id))
        .limit(1)
        .get();
      if (actorBeforeTargets) {
        const actorTurnStateBefore = CombatantTurnState.parse(
          fromJsonText<unknown>(actorBeforeTargets.turnState, null) ?? {},
        );
        // #1637 — VALIDATE THE ACTION-ECONOMY SPEND FIRST too, same convention as the spell-slot
        // check above and for the same reason: before any target consequence is written, not
        // late-and-unwind. Worse than #1571's bug (a silent CLAMP that at least kept the stored
        // value legal): this had NO check at all — `turnState.used[costSlot]` just grew past the
        // slot's max forever, so an actor could "spend" an action/bonus/reaction it did not have,
        // repeatedly, and the sheet recorded a value out of range rather than a rejected spend.
        // Issue #1921 — VALIDATE THE LIMITED-USE/RECHARGE SPEND FIRST too, same convention
        // (and for the same reason) as the spell-slot and action-economy checks above: fail
        // before any target consequence or undo snapshot is written, not late-and-unwind. A
        // second apply of an already-exhausted "Recharge 5–6" or "1/Day" action is refused
        // here, atomically against the LIVE row, rather than against whatever `spec.uses`
        // said at resolve time (which could be stale if a concurrent apply already spent it).
        this.assertCanPay(actor, adapter, resolution, usesSpend, actorTurnStateBefore, fromJsonText(actorBeforeTargets.actionUses, {}));
        concentrationBefore = actorTurnStateBefore.concentration;
        pendingConcentrationChecksBefore = actorTurnStateBefore.pendingConcentrationChecks.map(
          (check) => ({ ...check }),
        );
      }

      const concentratingCombatantIds = new Set<number>();
      if (ruleSystem === DND5E_ADAPTER_ID && resolution.targets.some((target) => target.totalDamage > 0)) {
        const encounterCombatants = tx
          .select({
            id: combatants.id,
            turnState: combatants.turnState,
            conditions: combatants.conditions,
            conditionInstances: combatants.conditionInstances,
          })
          .from(combatants)
          .where(eq(combatants.encounterId, liveEncounter.id))
          .all();
        for (const candidate of encounterCombatants) {
          if (fromJsonText<{ concentration?: string | null }>(candidate.turnState, {}).concentration != null) {
            concentratingCombatantIds.add(candidate.id);
          }
          for (const condition of readConditionInstances(candidate.conditionInstances, candidate.conditions)) {
            if (condition.isConcentration && condition.sourceCombatantId != null) {
              concentratingCombatantIds.add(condition.sourceCombatantId);
            }
          }
        }
      }

      // Issue #1452: snapshot all resolution targets before any consequences are written,
      // so cascade snapshots added later in the loop do not overwrite a target's own
      // pre-apply condition instances.
      const targetUndoById = new Map<number, StoredUndoTarget>();
      for (const t of resolution.targets) {
        const fresh = tx.select().from(combatants).where(eq(combatants.id, t.combatantId)).get();
        if (!fresh) continue;
        const conditionsBefore = fromJsonText<string[]>(fresh.conditions, []);
        const conditionInstancesBefore = readConditionInstances(fresh.conditionInstances, fresh.conditions);
        const targetTurnState = CombatantTurnState.parse(fromJsonText<unknown>(fresh.turnState, null) ?? {});
        const snapshot = {
          combatantId: fresh.id,
          hpBefore: fresh.hpCurrent,
          hpTempBefore: fresh.hpTemp,
          spBefore: fresh.spCurrent,
          rpBefore: fresh.rpCurrent,
          deathStateBefore: fresh.deathState,
          deathSaveSuccessesBefore: fresh.deathSaveSuccesses,
          deathSaveFailuresBefore: fresh.deathSaveFailures,
          conditionsBefore: [...conditionsBefore],
          conditionInstancesBeforeJson: toJsonText(conditionInstancesBefore),
          turnStateBeforeJson: toJsonText(targetTurnState),
          effectIdsAdded: [],
        };
        undoTargets.push(snapshot);
        targetUndoById.set(fresh.id, snapshot);
      }

      // Spend the actor's resources: action-economy slot, spell slot, concentration.
      // Issue #1452: break prior concentration BEFORE applying target consequences, so re-casting
      // a sustained spell (or casting a new concentration spell) clears the actor's old concentration
      // effects first, allowing target resolution to apply fresh condition instances cleanly.
      const actorFresh = tx.select().from(combatants).where(eq(combatants.id, actor.id)).get();
      if (actorFresh) {
        const turnState = CombatantTurnState.parse(fromJsonText<unknown>(actorFresh.turnState, null) ?? {});
        if (resolution.costSlot && resolution.costCount > 0) {
          this.spendActionEconomyCost(
            turnState,
            this.resolveActionEconomyCost(actorFresh, adapter, resolution.costSlot),
            resolution.costCount,
          );
        }
        const actorDropped = isCombatantDown(actorFresh) || actorFresh.deathState === 'dying' || actorFresh.deathState === 'dead';
        const actorIsConcentrating =
          turnState.concentration != null ||
          concentrationBefore != null ||
          tx
            .select({ conditionInstances: combatants.conditionInstances, conditions: combatants.conditions })
            .from(combatants)
            .where(eq(combatants.encounterId, encounter.id))
            .all()
            .some((candidate) =>
              readConditionInstances(candidate.conditionInstances, candidate.conditions).some(
                (condition) => condition.isConcentration && condition.sourceCombatantId === actor.id,
              ),
            );
        actorConcentrationTouched = resolution.startsConcentration || (actorIsConcentrating && actorDropped);
        if (actorConcentrationTouched) {
          // Issue #1452: before breaking the actor's concentration, snapshot the condition
          // instances of any non-target combatant that is currently sustaining the actor's
          // spell, so undoing this action can restore the replaced effect on those targets.
          const existingTargetIds = new Set(undoTargets.map((u) => u.combatantId));
          const allRows = tx
            .select()
            .from(combatants)
            .where(eq(combatants.encounterId, encounter.id))
            .all();
          for (const row of allRows) {
            if (existingTargetIds.has(row.id)) continue;
            const instances = readConditionInstances(row.conditionInstances, row.conditions);
            if (instances.some((condition) => condition.isConcentration && condition.sourceCombatantId === actor.id)) {
              undoTargets.push({
                combatantId: row.id,
                hpBefore: row.hpCurrent,
                hpTempBefore: row.hpTemp,
                deathStateBefore: row.deathState,
                deathSaveSuccessesBefore: row.deathSaveSuccesses,
                deathSaveFailuresBefore: row.deathSaveFailures,
                conditionsBefore: [...fromJsonText<string[]>(row.conditions, [])],
                conditionInstancesBeforeJson: toJsonText(instances),
                isCascadeSnapshot: true,
                effectIdsAdded: [],
              });
            }
          }

          // Issue #1902 rework (round 22, codex P2): a cascade off the actor's own
          // concentration break can mirror a DIFFERENT character's sheet.
          if (this.breakConcentration(tx, encounter.id, encounter.round, actor, turnState)) sheetMirrored = true;
        }
        if (resolution.startsConcentration) {
          // Queued saves belong to the PRIOR effect and must never break the new one,
          // even when no live link made the actor look like it was concentrating.
          turnState.pendingConcentrationChecks = [];
          if (!actorDropped) {
            turnState.concentration = resolution.actionName;
          }
        }
        // Issue #1921: spend the limited-use/recharge pool — already validated above against
        // `actorBeforeTargets` in this same transaction, so this write cannot exceed `max`.
        const combatantWrite: Partial<typeof combatants.$inferInsert> = { turnState: toJsonText(turnState) };
        if (usesSpend.key && resolution.usesSpent > 0) {
          const currentUses = fromJsonText<Record<string, { spent?: number }>>(actorFresh.actionUses, {});
          appliedUsesSpentDelta = resolution.usesSpent;
          appliedUsesKey = usesSpend.key;
          const nextUses = {
            ...currentUses,
            [usesSpend.key]: { spent: (currentUses[usesSpend.key]?.spent ?? 0) + resolution.usesSpent },
          };
          combatantWrite.actionUses = toJsonText(nextUses);
        }
        tx.update(combatants).set(combatantWrite).where(eq(combatants.id, actor.id)).run();
      }

      for (const t of resolution.targets) {
        const fresh = tx.select().from(combatants).where(eq(combatants.id, t.combatantId)).get();
        if (!fresh) continue;
        const undoRef = targetUndoById.get(fresh.id);
        if (!undoRef) continue;
        const liveTargetTurnState = CombatantTurnState.parse(
          fromJsonText<unknown>(fresh.turnState, null) ?? {},
        );
        const effects = fromJsonText<Array<Record<string, unknown>>>(fresh.activeEffects, []);
        const conditionsBefore = fromJsonText<string[]>(fresh.conditions, []);
        const net = t.healing - t.totalDamage;
        const state: CombatantHpState = {
          kind: fresh.kind as CombatantHpState['kind'],
          hpCurrent: fresh.hpCurrent,
          hpMax: fresh.hpMax,
          hpTemp: fresh.hpTemp,
          deathState: fresh.deathState as CombatantHpState['deathState'],
          deathSaveSuccesses: fresh.deathSaveSuccesses,
          deathSaveFailures: fresh.deathSaveFailures,
        };
        // Temp HP doesn't stack — take the higher of current and the grant.
        const hpTemp = Math.max(fresh.hpTemp, t.tempHp);
        const result = applyCombatantHp(
          state,
          {
            hpDelta: net !== 0 ? net : undefined,
            hpTemp,
          },
          // #1503 — route the HP/death model through the adapter so a system without 5e death
          // saves never has them written to its combatants.
          hpModelForAdapter(adapter),
        );
        // Starfinder damage goes through Stamina before hit points, as it does in the tracker.
        let { spCurrent, rpCurrent } = fresh;
        if (adapter.id === STARFINDER_ADAPTER_ID && net < 0) {
          const damaged = applyStarfinderDamage({ ...state, hpTemp, spCurrent, spMax: fresh.spMax, rpCurrent, rpMax: fresh.rpMax }, -net);
          ({ spCurrent, rpCurrent } = damaged);
          Object.assign(result, { hpCurrent: damaged.hpCurrent, hpTemp: damaged.hpTemp });
          // Only characters are dying; a creature at 0 is simply down (applyCombatantHp).
          if (fresh.kind === 'character') result.deathState = damaged.deathState;
        }
        const isConcentratingForDamage =
          concentratingCombatantIds.has(fresh.id) &&
          !(fresh.id === actor.id && resolution.startsConcentration);
        const concentrationCheck = concentrationCheckForDamage(
          isConcentratingForDamage,
          t.totalDamage,
        );
        const nextTargetTurnState = concentrationCheck
          ? enqueueConcentrationCheck(liveTargetTurnState, {
              id: `action-${chainId}-${fresh.id}`,
              ...concentrationCheck,
            })
          : liveTargetTurnState;

        // Conditions: union (idempotent).
        const conditions = new Set(conditionsBefore);
        for (const e of t.effects) if (e.condition) conditions.add(e.condition);

        // Structured active effects: add for durationed / save-ends / ongoing effects.
        const nextEffects = [...effects];
        for (const e of t.effects) {
          if (e.rounds === null && !e.saveEnds && e.ongoingDamage === 0) continue; // a plain condition, no timed effect
          const id = `act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
          nextEffects.push({
            id,
            name: `${resolution.actionName}: ${e.condition || 'effect'}`,
            kind: e.ongoingDamage > 0 ? 'ongoing-damage' : 'condition',
            timing: e.saveEnds ? 'end-of-turn' : 'none',
            roundsRemaining: e.rounds,
            amount: e.ongoingDamage > 0 ? e.ongoingDamage : null,
            saveAbility: null,
            saveDc: null,
            notes: e.condition || '',
          });
          undoRef.effectIdsAdded.push(id);
        }

        tx.update(combatants)
          .set({
            hpCurrent: result.hpCurrent,
            hpTemp: result.hpTemp,
            spCurrent,
            rpCurrent,
            deathState: result.deathState,
            deathSaveSuccesses: result.deathSaveSuccesses,
            deathSaveFailures: result.deathSaveFailures,
            turnState: toJsonText(nextTargetTurnState),
            // Structured instances must move with the names (see common/conditions.ts):
            // a resolved action that removes a condition has to drop its instance too.
            // Issue #1452: use the live conditionInstances so an earlier target's
            // concentration cascade is not resurrected when writing this target.
            ...conditionWriteSetFromNames([...conditions], fresh.conditionInstances),
            activeEffects: toJsonText(nextEffects),
          })
          .where(eq(combatants.id, fresh.id))
          .run();

        // Mirror the HP/condition slice onto a linked, live character sheet (issue #711/#486).
        if (fresh.kind === 'character' && fresh.characterId !== null && liveEncounter.status !== 'ended') {
          const sheetRow = tx
            .select({ conditionInstances: characters.conditionInstances, updatedAt: characters.updatedAt })
            .from(characters)
            .where(eq(characters.id, fresh.characterId))
            .get();
          const targetSheetToken = nextUpdatedAt(sheetRow?.updatedAt ?? nowIso());
          tx.update(characters)
            .set({
              hpCurrent: result.hpCurrent,
              hpTemp: result.hpTemp,
              ...(fresh.spMax > 0 || fresh.rpMax > 0 ? { spCurrent, rpCurrent } : {}),
              deathState: result.deathState,
              deathSaveSuccesses: result.deathSaveSuccesses,
              deathSaveFailures: result.deathSaveFailures,
              // #1047: the sheet has a structured copy now too, so the mirror must move
              // the pair or it recreates the #423 desync one table over.
              // The live condition name list is the combatant's; the structured instance
              // prior must come from the sheet itself or legacy rows will wipe sheet detail.
              ...sheetConditionWriteSetFromNames([...conditions], sheetRow?.conditionInstances ?? null),
              // Issue #1902 rework (round 10): nextUpdatedAt, not nowIso — see the
              // spell-slot spend write's comment below for why this token must advance on
              // every characters-row writer.
              updatedAt: targetSheetToken,
            })
            .where(eq(characters.id, fresh.characterId))
            .run();
          tx.update(combatants)
            .set({ sheetSyncedUpdatedAt: targetSheetToken })
            .where(eq(combatants.id, fresh.id))
            .run();
          sheetMirrored = true;
        }

        // Issue #1452: if a concentrating target is dropped by the resolved attack, break
        // its concentration the same way tracker damage does. Skip self-targets; the actor
        // break below handles them and avoids a double cascade.
        const targetDropped =
          isCombatantDown({ ...result, hpMax: fresh.hpMax }) || result.deathState === 'dying' || result.deathState === 'dead';
        if (targetDropped && fresh.id !== actor.id && concentratingCombatantIds.has(fresh.id)) {
          // Issue #1452: before breaking the target's concentration, snapshot the condition
          // instances of any other combatant sustaining the target's spell, so undo can
          // restore them.
          const existingTargetIds = new Set(undoTargets.map((u) => u.combatantId));
          const allRows = tx
            .select()
            .from(combatants)
            .where(eq(combatants.encounterId, encounter.id))
            .all();
          for (const row of allRows) {
            if (existingTargetIds.has(row.id)) continue;
            const instances = readConditionInstances(row.conditionInstances, row.conditions);
            if (instances.some((condition) => condition.isConcentration && condition.sourceCombatantId === fresh.id)) {
              undoTargets.push({
                combatantId: row.id,
                hpBefore: row.hpCurrent,
                hpTempBefore: row.hpTemp,
                deathStateBefore: row.deathState,
                deathSaveSuccessesBefore: row.deathSaveSuccesses,
                deathSaveFailuresBefore: row.deathSaveFailures,
                conditionsBefore: [...fromJsonText<string[]>(row.conditions, [])],
                conditionInstancesBeforeJson: toJsonText(instances),
                isCascadeSnapshot: true,
                effectIdsAdded: [],
              });
            }
          }

          // Issue #1902 rework (round 22, codex P2): same cascade-mirrors-a-third-sheet
          // gap as the actor's own break above.
          if (this.breakConcentration(tx, encounter.id, encounter.round, { id: fresh.id, name: fresh.name }, nextTargetTurnState)) sheetMirrored = true;
          tx.update(combatants).set({ turnState: toJsonText(nextTargetTurnState) }).where(eq(combatants.id, fresh.id)).run();
        }

        // Combat-log lines (name-free detail; deltas only — never a monster's exact HP). A creature's
        // line says what the action did: what it lost would tell how much it had left.
        const poolDelta =
          fresh.kind === 'character' ? result.hpCurrent + result.hpTemp + spCurrent - (fresh.hpCurrent + fresh.hpTemp + fresh.spCurrent) : net;
        if (poolDelta < 0) consequenceLogs.push({ type: 'damage', target: fresh.name, targetId: fresh.id, detail: `took ${-poolDelta} damage` });
        else if (poolDelta > 0) consequenceLogs.push({ type: 'heal', target: fresh.name, targetId: fresh.id, detail: `healed ${poolDelta} HP` });
        for (const c of conditions) if (!conditionsBefore.includes(c)) consequenceLogs.push({ type: 'condition', target: fresh.name, targetId: fresh.id, detail: `gained ${c}` });
        if (result.deathState === 'dead' && fresh.deathState !== 'dead') consequenceLogs.push({ type: 'death', target: fresh.name, targetId: fresh.id, detail: 'died' });
        else if ((fresh.kind === 'monster' || fresh.kind === 'npc') && result.hpCurrent <= 0 && fresh.hpCurrent > 0)
          consequenceLogs.push({ type: 'death', target: fresh.name, targetId: fresh.id, detail: 'dropped to 0 HP' });
      }
      // The spend was already validated (and the replacement blob computed) at the top of
      // this transaction, before any consequence above was written — this is just the write.
      // Issue #1902 rework (devin review PRRT_kwDOTdNRkM6WFOfH): re-read the character row
      // fresh immediately before this write. `breakConcentration` or target HP/condition
      // mirrors earlier in this transaction may have already advanced `characters.updatedAt`
      // beyond `spellSlotSpend.priorUpdatedAt`. Derive the final token from that current state
      // and update the linked combatant's `sheetSyncedUpdatedAt` to match.
      if (spellSlotSpend) {
        const freshChar = tx
          .select({ updatedAt: characters.updatedAt })
          .from(characters)
          .where(eq(characters.id, spellSlotSpend.characterId))
          .get();
        const finalToken = nextUpdatedAt(freshChar?.updatedAt ?? spellSlotSpend.priorUpdatedAt);
        tx.update(characters)
          .set({ spellSlots: toJsonText(spellSlotSpend.slots), updatedAt: finalToken })
          .where(eq(characters.id, spellSlotSpend.characterId))
          .run();
        tx.update(combatants)
          .set({ sheetSyncedUpdatedAt: finalToken })
          .where(
            and(
              eq(combatants.encounterId, encounter.id),
              eq(combatants.characterId, spellSlotSpend.characterId),
            ),
          )
          .run();
        sheetMirrored = true;
      }

      // Issue #1449: persist the pre-apply snapshot server-side, keyed by chainId, so undo()
      // can restore from THIS row rather than trusting the client-echoed undo token. Written in
      // the SAME transaction as the state it snapshots — a failed insert here rolls back the
      // whole apply rather than leaving state that was written but can never be safely undone.
      tx.insert(actionApplyChains)
        .values({
          id: chainId,
          encounterId: encounter.id,
          campaignId: encounter.campaignId,
          actorCombatantId: actor.id,
          appliedByUserId: user.id,
          actionName: resolution.actionName,
          targetsAllow,
          costSlot: resolution.costSlot,
          costCount: resolution.costCount,
          spellLevelSpent: resolution.spellLevelSpent,
          concentrationBefore,
          pendingConcentrationChecksBeforeJson: toJsonText(pendingConcentrationChecksBefore),
          startedConcentration: actorConcentrationTouched,
          // Issue #1921: the exact limited-use/recharge spend this apply wrote, so undo() can
          // refund precisely this amount.
          usesKey: appliedUsesKey,
          usesSpent: appliedUsesSpentDelta,
          targetsJson: toJsonText(undoTargets),
          createdAt: nowIso(),
        })
        .run();
      if (committedEncounter.status === 'running') {
        tx.update(encounters)
          .set({ combatantStateVersion: sql`${encounters.combatantStateVersion} + 1` })
          .where(eq(encounters.id, encounter.id))
          .run();
      }

      return undefined;
    });

    if (earlyToken) {
      return earlyToken;
    }

    // Persist correlated combat-log chain after commit (a log failure must not roll back the apply).
    this.persistActionChain(committedEncounter, committedEncounter.round, actor, chainId, performedBy, ruleSystem, resolution, consequenceLogs);

    void this.audit
      .log({
        actor: auditActor(user),
        actorRole: role,
        action: 'encounter.action.resolve',
        entityType: 'combatant',
        entityId: actor.id,
        campaignId: committedEncounter.campaignId,
        detail: JSON.stringify({ action: resolution.actionName, targets: resolution.targets.map((t) => t.combatantId) }),
      })
      .catch(() => undefined);

    if (!committedEncounter.hidden) this.events.emit({ type: 'encounter.updated', campaignId: committedEncounter.campaignId, encounterId: committedEncounter.id, sheetMirrored });

    return ActionUndoToken.parse({
      encounterId: committedEncounter.id,
      actorCombatantId: actor.id,
      actionName: resolution.actionName,
      chainId,
      targets: undoTargets,
      costSlot: resolution.costSlot,
      costCount: resolution.costCount,
      spellLevelSpent: resolution.spellLevelSpent,
      concentrationBefore,
      pendingConcentrationChecksBefore,
      startedConcentration: actorConcentrationTouched,
    });
  }

  /** Audit a rejected undo attempt (issue #1449) — this endpoint used to succeed silently on forged input. */
  private auditRejectedUndo(
    encounter: typeof encounters.$inferSelect,
    token: ActionUndoToken,
    user: RequestUser,
    role: Role,
    reason: string,
  ): void {
    void this.audit
      .log({
        actor: auditActor(user),
        actorRole: role,
        action: 'encounter.action.undo_rejected',
        entityType: 'encounter',
        entityId: encounter.id,
        campaignId: encounter.campaignId,
        detail: JSON.stringify({ reason, chainId: token.chainId, claimedActorCombatantId: token.actorCombatantId }),
      })
      .catch(() => undefined);
  }

  /**
   * Everyone sees when a creature drops, so an action with a chosen amount and an undo, over and
   * over, would find its exact hit points. A player may take back one mistaken kill of a creature
   * whose hit points they cannot read. After its second drop in the fight, only the DM can undo.
   */
  private assertUndoIsNoSearch(
    encounter: typeof encounters.$inferSelect,
    storedTargets: StoredUndoTarget[],
    token: ActionUndoToken,
    user: RequestUser,
    role: Role,
  ): void {
    const restoredIds = storedTargets.filter((t) => !t.isCascadeSnapshot).map((t) => t.combatantId);
    const drops = this.db
      .select({ targetId: encounterEvents.targetId })
      .from(encounterEvents)
      .where(and(eq(encounterEvents.encounterId, encounter.id), eq(encounterEvents.type, 'death'), inArray(encounterEvents.targetId, restoredIds)))
      .all();
    const droppedTwice = this.db
      .select()
      .from(combatants)
      .where(and(eq(combatants.encounterId, encounter.id), inArray(combatants.id, restoredIds)))
      .all()
      .some(
        (c) =>
          !showsExactHp({ ...c, kind: c.kind as CombatantKind }, encounter.monsterHpDisplay as MonsterHpDisplay, user.id) &&
          drops.filter((d) => d.targetId === c.id).length > 1,
      );
    if (!droppedTwice) return;
    this.auditRejectedUndo(encounter, token, user, role, 'creature_dropped_twice');
    throw new ForbiddenException('This creature has dropped more than once in this fight, so you cannot undo this. Please ask the DM to correct its hit points.');
  }

  /**
   * Reverse an applied resolution (issue #414 undo). Restores each target's HP / temp HP /
   * death-save state / conditions to the pre-apply snapshot, removes the effects the apply
   * added, and refunds the actor's action-economy slot, spell slot, and concentration. The DM
   * may undo any resolution; a player only one whose actor is their own character, and not on a
   * creature that has dropped twice (see `assertUndoIsNoSearch`).
   *
   * Issue #1449: `token` is a LOOKUP KEY, not a source of truth. Only `token.chainId` is
   * trusted; every other field the client echoes back (actor, targets, hpBefore, costs,
   * concentration) is ignored in favor of the `action_apply_chains` row `apply()` persisted
   * for that exact chain. A token naming an unrelated combatant, a chain from a different
   * encounter, or a chain that was never applied here (or already undone) is rejected before
   * any state is touched.
   */
  undo(encounterId: number, token: ActionUndoToken, user: RequestUser, role: Role): { ok: true } {
    const encounter = this.encounterRowOrThrow(encounterId);
    // Issue #1902 rework (round 19, codex P2 sweep continuation): mirrors `apply()`'s own
    // `sheetMirrored` tracking (see that method's doc comment) — undo restores each
    // target's HP/condition slice and refunds a spent spell slot, both onto the linked
    // character sheet, so this event needs the same precise tag as apply's.
    let sheetMirrored = false;
    if (token.encounterId !== encounterId) {
      this.auditRejectedUndo(encounter, token, user, role, 'cross_encounter_token');
      throw new BadRequestException('Undo token is for a different encounter.');
    }
    if (!token.chainId) {
      this.auditRejectedUndo(encounter, token, user, role, 'missing_chain_id');
      throw new BadRequestException('Undo token has no chain id.');
    }
    const chain = this.db.select().from(actionApplyChains).where(eq(actionApplyChains.id, token.chainId)).get();
    if (!chain) {
      this.auditRejectedUndo(encounter, token, user, role, 'unknown_chain_id');
      throw new BadRequestException('This action was never applied on this server (unknown chain).');
    }
    if (chain.encounterId !== encounterId) {
      this.auditRejectedUndo(encounter, token, user, role, 'cross_encounter_chain');
      throw new BadRequestException('This chain belongs to a different encounter.');
    }
    if (chain.undoneAt) {
      this.auditRejectedUndo(encounter, token, user, role, 'already_undone');
      throw new BadRequestException('This action was already undone.');
    }

    // The actor and every target below come from the STORED chain, never from `token` — see
    // doc comment above. `combatantRowOrThrow` scopes the actor read to this encounter,
    // matching the apply-side check the original vulnerability report called out.
    const actor = this.combatantRowOrThrow(encounterId, chain.actorCombatantId);
    const adapter = this.adapterForCampaign(encounter.campaignId);
    if (role !== 'dm') {
      // Issue #1450 defense in depth: undo() never routes through policyFor, so it needs
      // its own role floor. Ownership alone is not enough — a member demoted from player
      // to viewer keeps `characters.ownerUserId`, so the ownership check below would
      // otherwise still pass for them.
      if (!roleAtLeast(role, 'player')) {
        this.auditRejectedUndo(encounter, token, user, role, 'viewer_role');
        throw new ForbiddenException('Viewers may not undo combat actions.');
      }
      if (!this.isCombatantControlledBy(actor, user, role)) {
        this.auditRejectedUndo(encounter, token, user, role, 'not_actor_owner');
        throw new ForbiddenException('Only the DM or controlling player may undo an action.');
      }
    }

    const targetsAllowParsed = ActionTargetAllow.safeParse(chain.targetsAllow);
    const targetsAllow: ActionTargetAllow = targetsAllowParsed.success ? targetsAllowParsed.data : 'any';
    const storedTargets = fromJsonText<StoredUndoTarget[]>(chain.targetsJson, []);
    const actorIsStoredTarget = storedTargets.some((t) => t.combatantId === actor.id && !t.isCascadeSnapshot);
    if (role !== 'dm') this.assertUndoIsNoSearch(encounter, storedTargets, token, user, role);
    // Issue #1449: re-run the same target-allow gate `apply()` enforced at commit time, for
    // defense in depth — every stored target that still EXISTS is scoped to this encounter
    // and legality-checked before anything is written. A target combatant can legitimately
    // be removed from the fight between apply and undo (removeCombatant is ordinary DM
    // cleanup, e.g. clearing out a killed monster); skip it here rather than throw, matching
    // the revert loop below (`if (!fresh) continue`) — a REMOVED target is not the same as a
    // FORGED one, and only the latter should ever block an otherwise-legitimate undo.
    for (const t of storedTargets) {
      // Issue #1452: cascade snapshots are added only to restore dropped conditions;
      // they were never real targets of the action and must not be re-validated by the
      // action's own target-allow rule.
      if (t.isCascadeSnapshot) continue;
      const target = this.db
        .select()
        .from(combatants)
        .where(and(eq(combatants.id, t.combatantId), eq(combatants.encounterId, encounterId)))
        .get();
      if (!target) continue;
      this.assertTargetAllowed(targetsAllow, actor, target, chain.actionName);
    }

    const pendingConcentrationChecksBefore = fromJsonText<PendingConcentrationCheck[]>(
      chain.pendingConcentrationChecksBeforeJson,
      [],
    );

    this.db.transaction((tx) => {
      // `encounter` was read before this transaction for token and authorization
      // validation. Use a transaction-local row for the combat-state marker: a fight
      // can start in the interval, and its action undo must still invalidate a removal
      // undo's exact-pointer snapshot.
      const committedEncounter = tx.select().from(encounters).where(eq(encounters.id, encounterId)).get();
      if (!committedEncounter) throw new NotFoundException(`Encounter ${encounterId} not found.`);
      // Claim the chain (single-use) FIRST, inside the same transaction as the revert. A
      // concurrent second undo either sees `undoneAt` already set above and never reaches
      // here, or loses this conditional UPDATE (0 rows changed) and is rejected instead of
      // double-reverting the same chain.
      const claimed = tx
        .update(actionApplyChains)
        .set({ undoneAt: nowIso() })
        .where(and(eq(actionApplyChains.id, chain.id), isNull(actionApplyChains.undoneAt)))
        .run();
      if (claimed.changes === 0) {
        throw new BadRequestException('This action was already undone.');
      }

      for (const t of storedTargets) {
        const fresh = tx
          .select()
          .from(combatants)
          .where(and(eq(combatants.id, t.combatantId), eq(combatants.encounterId, encounterId)))
          .get();
        if (!fresh) continue;
        const effects = fromJsonText<Array<Record<string, unknown>>>(fresh.activeEffects, []);
        const keptEffects = effects.filter((e) => !t.effectIdsAdded.includes(String(e.id)));
        const parsedInstances = t.conditionInstancesBeforeJson
          ? ConditionInstance.array().safeParse(fromJsonText<unknown>(t.conditionInstancesBeforeJson, []))
          : null;
        const conditionInstancesBefore = parsedInstances?.success ? parsedInstances.data : null;
        // Issue #1452: undo must not clobber unrelated turn progress (movement, used slots,
        // other pending saves). Start from the LIVE turn state, remove only this chain's
        // queued check, then merge the concentration slice back from the pre-apply snapshot.
        const liveTurnState = CombatantTurnState.parse(fromJsonText<unknown>(fresh.turnState, null) ?? {});
        const checkId = `action-${chain.id}-${fresh.id}`;
        liveTurnState.pendingConcentrationChecks = liveTurnState.pendingConcentrationChecks.filter(
          (check) => check.id !== checkId,
        );
        if (t.turnStateBeforeJson) {
          const beforeTurnState = CombatantTurnState.parse(fromJsonText<unknown>(t.turnStateBeforeJson, null) ?? {});
          // Issue #1452: only roll the concentration label back to the pre-apply value when
          // this chain's effect (or the break it caused) is still the current one. If a later
          // action changed concentration, leave that later value intact.
          if (
            liveTurnState.concentration === chain.actionName ||
            (liveTurnState.concentration == null && beforeTurnState.concentration != null)
          ) {
            liveTurnState.concentration = beforeTurnState.concentration;
          }
          if (chain.startedConcentration) {
            const liveIds = new Set(liveTurnState.pendingConcentrationChecks.map((c) => c.id));
            const restored = beforeTurnState.pendingConcentrationChecks.filter((c) => !liveIds.has(c.id));
            liveTurnState.pendingConcentrationChecks = [...restored, ...liveTurnState.pendingConcentrationChecks].slice(
              -MAX_PENDING_CONCENTRATION_CHECKS,
            );
          }
        }
        // Issue #1452: cascade snapshots were never real targets; they only exist so undo can
        // re-apply condition instances that a broken concentration removed. Their HP/effects
        // must not be rolled back, or bystanders that took damage in the meantime would regress.
        const hpRestore: Record<string, unknown> = t.isCascadeSnapshot
          ? {}
          : {
              hpCurrent: t.hpBefore,
              hpTemp: t.hpTempBefore,
              spCurrent: t.spBefore,
              rpCurrent: t.rpBefore,
              deathState: t.deathStateBefore,
              deathSaveSuccesses: t.deathSaveSuccessesBefore,
              deathSaveFailures: t.deathSaveFailuresBefore,
            };
        tx.update(combatants)
          .set({
            ...hpRestore,
            // Issue #1452: when we stored full condition instances before the apply, use them
            // to restore the exact structured state instead of re-deriving from names.
            ...(conditionInstancesBefore
              ? conditionWriteSetFromInstances(conditionInstancesBefore)
              : conditionWriteSetFromNames(t.conditionsBefore, fresh.conditionInstances)),
            activeEffects: toJsonText(keptEffects),
            turnState: toJsonText(liveTurnState),
          })
          .where(eq(combatants.id, fresh.id))
          .run();
        if (fresh.kind === 'character' && fresh.characterId !== null && encounter.status !== 'ended') {
          const undoSheetRow = tx
            .select({ conditionInstances: characters.conditionInstances, updatedAt: characters.updatedAt })
            .from(characters)
            .where(eq(characters.id, fresh.characterId))
            .get();
          const undoSheetPriorInstances = undoSheetRow?.conditionInstances ?? null;
          const sheetHpRestore: Record<string, unknown> = t.isCascadeSnapshot
            ? {}
            : {
                hpCurrent: t.hpBefore,
                hpTemp: t.hpTempBefore,
                ...(fresh.spMax > 0 || fresh.rpMax > 0 ? { spCurrent: t.spBefore, rpCurrent: t.rpBefore } : {}),
                deathState: t.deathStateBefore,
                deathSaveSuccesses: t.deathSaveSuccessesBefore,
                deathSaveFailures: t.deathSaveFailuresBefore,
              };
          const undoSheetToken = nextUpdatedAt(undoSheetRow?.updatedAt ?? nowIso());
          tx.update(characters)
            .set({
              ...sheetHpRestore,
              // Issue #1452: mirror the combatant condition restore onto the linked sheet.
              ...(conditionInstancesBefore
                ? sheetConditionWriteSetFromInstances(conditionInstancesBefore)
                : sheetConditionWriteSetFromNames(t.conditionsBefore, undoSheetPriorInstances)),
              // Issue #1902 rework (round 10): nextUpdatedAt, not nowIso — see the apply-side
              // spell-slot write's comment below for why this CAS token must advance on
              // EVERY characters-row writer, not just patchSpellSlots.
              updatedAt: undoSheetToken,
            })
            .where(eq(characters.id, fresh.characterId))
            .run();
          tx.update(combatants)
            .set({ sheetSyncedUpdatedAt: undoSheetToken })
            .where(eq(combatants.id, fresh.id))
            .run();
          sheetMirrored = true;
        }
      }
      // Refund the actor's resources — from the STORED chain, never the client token.
      // #1637 review: this is the mirror image of the apply-side spend, and was ALREADY correct
      // — a refund can only ever SUBTRACT from `used`, and `Math.max(0, ...)` already floors it
      // at zero, so there is no "goes out of range" direction here the way the unguarded spend
      // had. This matches `applySpellSlotDelta`'s own asymmetry (spend errors, restore clamps —
      // see packages/schema/src/spell-slots.ts): a restore cannot invent a slot, so refusing an
      // overshoot would be noise, not protection. No change needed; documented so a future
      // reader does not have to re-derive that this was checked.
      const actorFresh = tx.select().from(combatants).where(eq(combatants.id, actor.id)).get();
      if (actorFresh) {
        const turnState = CombatantTurnState.parse(fromJsonText<unknown>(actorFresh.turnState, null) ?? {});
        if (chain.costSlot && chain.costCount > 0) {
          this.refundActionEconomyCost(
            turnState,
            this.resolveActionEconomyCost(actorFresh, adapter, chain.costSlot),
            chain.costCount,
          );
        }
        if (chain.startedConcentration && !actorIsStoredTarget) {
          // The actor's concentration was started or broken by this action and it is not one of
          // the stored target rows (which already merged their turn-state slice). Restore the
          // pre-apply concentration marker and pending checks only when this chain's effect is
          // still the current one.
          if (
            turnState.concentration === chain.actionName ||
            (turnState.concentration == null && chain.concentrationBefore != null)
          ) {
            turnState.concentration = chain.concentrationBefore;
            turnState.pendingConcentrationChecks = pendingConcentrationChecksBefore.map((check) => ({
              ...check,
            }));
          }
        }
        const combatantWrite: Partial<typeof combatants.$inferInsert> = { turnState: toJsonText(turnState) };
        // Issue #1921: refund the exact limited-use/recharge spend this chain wrote — the
        // same asymmetry as the action-economy refund above (a refund can only SUBTRACT
        // from `spent`, floored at 0, so there is no overshoot direction to reject here).
        if (chain.usesKey && chain.usesSpent > 0) {
          const currentUses = fromJsonText<Record<string, { spent?: number }>>(actorFresh.actionUses, {});
          const spentNow = currentUses[chain.usesKey]?.spent ?? 0;
          combatantWrite.actionUses = toJsonText({
            ...currentUses,
            [chain.usesKey]: { spent: Math.max(0, spentNow - chain.usesSpent) },
          });
        }
        tx.update(combatants).set(combatantWrite).where(eq(combatants.id, actor.id)).run();
      }
      if (chain.spellLevelSpent > 0 && actor.characterId !== null) {
        const character = tx.select().from(characters).where(eq(characters.id, actor.characterId)).get();
        if (character) {
          const slots = fromJsonText<Record<string, { max: number; used: number }>>(character.spellSlots, {});
          const slot = slots[String(chain.spellLevelSpent)];
          if (slot) {
            slot.used = Math.max(0, (slot.used ?? 0) - 1);
            // Issue #1902 rework (round 10): nextUpdatedAt, not nowIso — `updatedAt` is a
            // CAS token `patchSpellSlots`'s `expectedUpdatedAt` guard depends on advancing
            // on EVERY spellSlots writer. `character` was read INSIDE this same
            // transaction just above, so there's no separate atomicity gap to guard here
            // (unlike `restParty`'s pre-transaction plan).
            const sheetToken = nextUpdatedAt(character.updatedAt);
            tx.update(characters).set({ spellSlots: toJsonText(slots), updatedAt: sheetToken }).where(eq(characters.id, actor.characterId)).run();
            tx.update(combatants)
              .set({ sheetSyncedUpdatedAt: sheetToken })
              .where(
                and(
                  eq(combatants.encounterId, committedEncounter.id),
                  eq(combatants.characterId, actor.characterId),
                ),
              )
              .run();
            sheetMirrored = true;
          }
        }
      }
      if (committedEncounter.status === 'running') {
        tx.update(encounters)
          .set({ combatantStateVersion: sql`${encounters.combatantStateVersion} + 1` })
          .where(eq(encounters.id, encounterId))
          .run();
      }
    });

    const undoChainId = `chain-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const performedBy = this.performedByFrom(user, role);
    this.db
      .insert(encounterEvents)
      .values({
        encounterId: encounter.id,
        round: encounter.round,
        type: 'correction',
        actor: actor.name,
        actorId: actor.id,
        target: null,
        targetId: null,
        detail: `undid ${chain.actionName}`,
        chainId: undoChainId,
        parentEventId: null,
        phase: 'undo',
        performedByJson: JSON.stringify(performedBy),
        metadataJson: JSON.stringify({ actionName: chain.actionName, undoOfChainId: chain.id }),
        createdAt: nowIso(),
      })
      .run();

    void this.audit
      .log({
        actor: auditActor(user),
        actorRole: role,
        action: 'encounter.action.undo',
        entityType: 'combatant',
        entityId: actor.id,
        campaignId: encounter.campaignId,
        detail: JSON.stringify({ action: chain.actionName, chainId: chain.id, targets: storedTargets.map((t) => t.combatantId) }),
      })
      .catch(() => undefined);

    if (!encounter.hidden) this.events.emit({ type: 'encounter.updated', campaignId: encounter.campaignId, encounterId: encounter.id, sheetMirrored });
    return { ok: true };
  }

  /**
   * Break a combatant's concentration inside an apply transaction (issue #1452). Removes all
   * condition instances sourced from the caster across the encounter, updates linked character
   * sheets, logs one combat event per removed condition, and clears the caster's turn-state
   * concentration + pending checks.
   */
  private breakConcentration(
    tx: SyncDb,
    encounterId: number,
    round: number,
    caster: { id: number; name: string },
    turnState: { concentration: string | null; pendingConcentrationChecks: unknown[] },
  ): boolean {
    // Issue #1902 rework (round 22, codex P2): returns whether this cascade mirrored any
    // character sheet, so both callers below can OR it into their own `sheetMirrored`
    // flag — a caster/target dropping concentration can cascade a condition-removal write
    // onto a THIRD, character-linked combatant that isn't the caster or the direct action
    // target, which neither caller could see without this signal.
    let sheetMirrored = false;
    const allRows = tx
      .select({
        id: combatants.id,
        name: combatants.name,
        characterId: combatants.characterId,
        conditions: combatants.conditions,
        conditionInstances: combatants.conditionInstances,
      })
      .from(combatants)
      .where(eq(combatants.encounterId, encounterId))
      .all();
    const withInstances = allRows.map((r) => ({
      id: r.id,
      name: r.name,
      characterId: r.characterId,
      conditionInstances: readConditionInstances(r.conditionInstances, r.conditions),
    }));
    const { updatedCombatants, removed } = cascadeConcentrationLoss(withInstances, caster.id);
    const now = nowIso();
    for (const [combatantId, instances] of updatedCombatants) {
      const row = withInstances.find((row2) => row2.id === combatantId);
      if (!row) continue;
      const write: Partial<typeof combatants.$inferInsert> = conditionWriteSetFromInstances(instances);
      // Issue #1902 rework (round 13, codex P2; corrected round 18, codex P2): computed
      // ONCE, BEFORE either write, and reused for both — `sheetSyncedUpdatedAt` on the
      // combatant is defined as "the sheet's `updatedAt` at the moment of sync"
      // (`CharactersService.syncActiveCombatants`/`updateCombatant`'s mirror both write
      // one shared value to both rows), and `canWriteBackHp`/`endEncounter`'s CAS
      // predicate compare it directly against the sheet's ACTUAL `updatedAt`. Round 13
      // advanced the character's token per-character but still stamped the combatant
      // with the shared `now` — the identical mismatch class already fixed for
      // `endEncounter` (round 15) and `applyPartyRecovery`/`undoPartyRecovery` (round 17).
      let sheetToken: string | undefined;
      if (row.characterId != null) {
        const currentChar = tx.select({ updatedAt: characters.updatedAt }).from(characters).where(eq(characters.id, row.characterId)).get();
        sheetToken = nextUpdatedAt(currentChar?.updatedAt ?? now);
        Object.assign(write, { sheetSyncedUpdatedAt: sheetToken });
      }
      tx.update(combatants).set(write).where(eq(combatants.id, combatantId)).run();
      if (row.characterId != null) {
        tx.update(characters)
          .set({ ...sheetConditionWriteSetFromInstances(instances), updatedAt: sheetToken! })
          .where(eq(characters.id, row.characterId))
          .run();
        sheetMirrored = true;
      }
    }
    for (const r of removed) {
      const targetName = allRows.find((row2) => row2.id === r.combatantId)?.name ?? 'Unknown';
      tx.insert(encounterEvents)
        .values({
          encounterId,
          round,
          type: 'condition',
          actor: caster.name,
          actorId: caster.id,
          target: targetName,
          targetId: r.combatantId,
          detail: `condition expired: ${r.condition.name} (concentration broken)`,
          chainId: null,
          parentEventId: null,
          phase: null,
          performedByJson: null,
          metadataJson: null,
          createdAt: now,
        })
        .run();
    }
    turnState.concentration = null;
    turnState.pendingConcentrationChecks = [];
    return sheetMirrored;
  }
}
