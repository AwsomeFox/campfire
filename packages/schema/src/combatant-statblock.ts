/**
 * Combatant statblock model + action expansion (issue #425).
 *
 * Manual monsters store a bounded {@link CombatantStatblock} on the combatant row;
 * compendium monsters expand their linked rule-entry `dataJson` into the same
 * {@link CharacterAction} shape at read time. Both paths feed the structured action
 * resolver (#414) so DMs can run attacks/saves without leaving the tracker.
 */
import { z } from 'zod';
import { ActionCost, ActionSpec, isResolvableSpec } from './action-resolver';
import { CharacterAction } from './character-action';
import { damagePartAmount, readDamageAmount, readDamageList } from './damage-list';

// ---------------------------------------------------------------------------
// Inline help (issue #425) — surfaced in the statblock editor + Use flow.
// ---------------------------------------------------------------------------

/** Field-level help for the quick statblock editor and action controls. */
export const COMBATANT_STATBLOCK_HELP = {
  ac: 'Armor Class — the target number an attack roll must meet or exceed. Leave blank if unknown.',
  hp: 'Max HP for this statblock — the template value. Saving to the campaign library carries it along, and adding from the library seeds the new combatant’s Max HP from it. Leave blank if unknown.',
  abilityScores: 'Ability scores or modifiers used for attack/save math when an action does not carry an explicit bonus.',
  actions: 'Named attacks, spells, and features. Actions with enough structure show a Use button; others keep their full prose.',
  traits: 'Passive special abilities (keen senses, magic resistance, etc.).',
  notes: 'Freeform DM notes — never used for resolver math.',
  actionName: 'Short label shown on the combat card and in the turn workspace.',
  actionKind: 'Category hint: melee, ranged, spell, reaction, legendary, or feature.',
  toHit: 'Printed attack bonus (e.g. +5). When set, it overrides ability-based math.',
  damage: 'Damage expression shown in prose (e.g. 2d6+3 slashing).',
  targetAc: 'Which defence the attack compares against (usually AC).',
  actionNotes: 'Full rules text — always preserved even when the action is resolver-ready.',
  resolvable: 'When true, Campfire can roll attack/save math and apply damage atomically.',
  library: 'Campaign library entries can be cloned, edited, and re-added to future encounters.',
} as const;

// ---------------------------------------------------------------------------
// Statblock data model
// ---------------------------------------------------------------------------

/** Longest rules text one statblock action keeps. Real imported actions run to ~1,800 characters. */
export const STATBLOCK_ACTION_NOTES_MAX = 2000;

/** Who to credit for a statblock copied out of a rule pack (issue #2229). '' = not recorded. */
export const StatblockProvenance = z.object({
  source: z.string().max(500).default(''),
  license: z.string().max(500).default(''),
  attribution: z.string().max(500).default(''),
  author: z.string().max(500).default(''),
  sourceUrl: z
    .string()
    .max(500)
    .refine((url) => !url || /^https?:\/\//i.test(url), 'Source URL must be http(s)')
    .default(''),
});
export type StatblockProvenance = z.infer<typeof StatblockProvenance>;

export const CombatantStatblock = z.object({
  // Issue #2228: attacks read this, so an armor class nobody stated must stay `null` ("not
  // set") — a numeric default here would silently override a linked compendium value.
  // 99, not 40: published high-level Pathfinder 2e creatures go past 40 (issue #2229).
  ac: z.number().int().min(0).max(99).nullable().default(null),
  // Max HP TEMPLATE for this statblock (issue #2080) — distinct from the running
  // combatant row's `hpMax`, which is the live in-encounter total. Nullable, with
  // NO numeric default: a statblock persisted before this field existed has no
  // "hp" key at all, and `.default(null)` makes that parse identically to an
  // explicit `null` rather than throwing — the only way an old campaign-library
  // row survives this change. A statblock that genuinely has no known HP yet
  // (a fresh manual monster the DM hasn't stated HP for, a hazard with no HP
  // concept) stays representable as "unknown" instead of being forced to an
  // invented number — inventing one here is exactly the `: 10` bug this field
  // exists to remove; callers that need a concrete Max HP (adding a combatant)
  // must resolve or ask for one explicitly, same as any other unresolvable HP.
  hp: z.number().int().min(1).nullable().default(null),
  abilityScores: z.record(z.string(), z.number().int()).default(() => ({
    STR: 10,
    DEX: 10,
    CON: 10,
    INT: 10,
    WIS: 10,
    CHA: 10,
  })),
  actions: z
    .array(CharacterAction.extend({ notes: z.string().max(STATBLOCK_ACTION_NOTES_MAX).default('') }))
    .max(50)
    .default([]),
  resources: z.record(z.string().max(80), z.any()).default({}),
  spellSlots: z.record(z.string().regex(/^[1-9]$/), z.any()).default({}),
  traits: z
    .array(z.object({ name: z.string().max(120).default(''), text: z.string().max(1200).default('') }))
    .max(30)
    .default([]),
  notes: z.string().max(2000).default(''),
  // Lives inside the statblock so the credit follows it through clone, export, templates and
  // encounters. Absent on hand-written statblocks and on rows saved before this field existed.
  provenance: StatblockProvenance.optional(),
});
export type CombatantStatblock = z.infer<typeof CombatantStatblock>;

const statblockFields = CombatantStatblock.shape;
/**
 * An edit to a statblock (issue #2241): only the fields the caller sends. The defaults are
 * removed so that a field left out stays absent instead of looking like a deliberate value.
 */
export const CombatantStatblockPatch = z
  .object({
    ac: statblockFields.ac.removeDefault().describe('Armor class; null clears it, leave it out to keep it'),
    hp: statblockFields.hp.removeDefault().describe('Maximum hit points; null clears it, leave it out to keep it'),
    abilityScores: statblockFields.abilityScores.removeDefault(),
    actions: statblockFields.actions.removeDefault(),
    resources: statblockFields.resources.removeDefault(),
    spellSlots: statblockFields.spellSlots.removeDefault(),
    traits: statblockFields.traits.removeDefault(),
    notes: statblockFields.notes.removeDefault(),
    provenance: statblockFields.provenance,
  } satisfies Record<keyof typeof statblockFields, z.ZodTypeAny>)
  .partial();
export type CombatantStatblockPatch = z.infer<typeof CombatantStatblockPatch>;

/**
 * Apply an edit to a statblock. A field that is sent replaces that field; the rest is kept.
 * In a partial edit, abilityScores also keeps the abilities that were not named. A statblock sent
 * with every field is taken as it is, so an editor can still remove an ability by leaving it out.
 *
 * `entryScores` are the compendium entry's scores, for a base whose own scores are only filled-in
 * 10s ({@link hasOnlyDefaultAbilityScores}). They replace those 10s. An editor that sends the whole
 * list back repeats the 10s nobody changed, so there a 10 still means "not given".
 */
export function applyCombatantStatblockPatch(
  base: CombatantStatblock,
  patch: CombatantStatblockPatch,
  entryScores: Record<string, number> = {},
): CombatantStatblock {
  const repair = Object.keys(entryScores).length > 0;
  const scores = canonicalAbilityKeys(repair ? entryScores : base.abilityScores);
  const next = { ...base, ...(repair ? { abilityScores: scores } : {}), ...patch };
  const complete = Object.keys(statblockFields).every((field) => field === 'provenance' || field in patch);
  if (patch.abilityScores) {
    const sent = canonicalAbilityKeys(patch.abilityScores);
    if (repair && (complete || Object.keys(base.abilityScores).every((key) => key in sent))) {
      for (const key of Object.keys(sent)) if (sent[key] === base.abilityScores[key]) sent[key] = scores[key] ?? sent[key];
      next.abilityScores = sent;
    }
    if (!complete) next.abilityScores = { ...scores, ...sent };
  }
  return CombatantStatblock.parse(next);
}

function canonicalAbilityKeys(scores: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(scores).map(([key, value]) => [ABILITY_ALIASES[key.toLowerCase()] ?? key.toUpperCase(), value]));
}

/**
 * Six 10s are also what a statblock sent without ability scores was saved with, so on a creature
 * whose compendium entry states scores they count as "not given". Six 10s that somebody typed in
 * look the same and are read the same way.
 */
export function hasOnlyDefaultAbilityScores(scores: Record<string, number>): boolean {
  const defaults = statblockFields.abilityScores.parse(undefined);
  return Object.keys(scores).length === Object.keys(defaults).length && Object.keys(defaults).every((key) => scores[key] === defaults[key]);
}

/** Sensible defaults for a brand-new manual monster (issue #425). */
export function defaultCombatantStatblock(): CombatantStatblock {
  return CombatantStatblock.parse({
    ac: null,
    abilityScores: { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 },
    actions: [
      {
        name: 'Claw',
        kind: 'melee',
        toHit: '+3',
        damage: '1d4+1 slashing',
        targetAc: 'AC',
        notes: 'Melee Weapon Attack.',
        spec: {
          mode: 'attack',
          attack: { bonus: '+3' },
          cost: { slot: 'action', count: 1 },
          targets: { count: 1, allow: 'enemy' },
          outcomes: { hit: { damage: [{ formula: '1d4', flat: 1, type: 'slashing' }] } },
        },
      },
    ],
    traits: [],
    notes: '',
  });
}

// ---------------------------------------------------------------------------
// Campaign library (homebrew monsters reusable across encounters)
// ---------------------------------------------------------------------------

export const CampaignLibraryMonster = z.object({
  id: z.number().int(),
  campaignId: z.number().int(),
  name: z.string().min(1).max(120),
  statblock: CombatantStatblock,
  sourceRuleEntryId: z.number().int().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CampaignLibraryMonster = z.infer<typeof CampaignLibraryMonster>;

export const CampaignLibraryMonsterCreate = z.object({
  name: z.string().min(1).max(120),
  statblock: CombatantStatblock.optional().describe(
    'The statblock to save. Omit it and pass sourceRuleEntryId to copy a compendium monster instead.',
  ),
  sourceRuleEntryId: z
    .number()
    .int()
    .optional()
    .describe('Compendium monster this comes from. Without a statblock, the server converts that entry.'),
});
export type CampaignLibraryMonsterCreate = z.infer<typeof CampaignLibraryMonsterCreate>;

/** One thing a compendium copy could not carry over in full (issue #2229). */
export const StatblockCopyGap = z.object({
  /** What was affected, e.g. "speed" or "action: Fire Breath". */
  field: z.string(),
  /**
   * `unsupported`: library monsters have nowhere to store it. `missing`: the source has no
   * value, so it is blank. `unstorable`: the source has one that a statblock cannot hold (see
   * `value`), so it is blank. `shortened`: only part of it was kept. `rollByHand`: an action whose
   * damage is not known in full, so it has no one-click roll and the DM rolls from its text.
   */
  reason: z.enum(['unsupported', 'missing', 'unstorable', 'shortened', 'rollByHand']),
  /** The source's own value, for `unstorable`. */
  value: z.string().optional(),
});
export type StatblockCopyGap = z.infer<typeof StatblockCopyGap>;

/** Create response. `notCopied` is present only when the server converted a compendium entry. */
export const CampaignLibraryMonsterCreated = CampaignLibraryMonster.extend({
  notCopied: z.array(StatblockCopyGap).optional(),
});
export type CampaignLibraryMonsterCreated = z.infer<typeof CampaignLibraryMonsterCreated>;

export const CampaignLibraryMonsterUpdate = z
  .object({
    name: z.string().min(1).max(120),
    statblock: CombatantStatblock,
  })
  .partial();
export type CampaignLibraryMonsterUpdate = z.infer<typeof CampaignLibraryMonsterUpdate>;

// ---------------------------------------------------------------------------
// Compendium → CharacterAction expansion
// ---------------------------------------------------------------------------

const ABILITY_ALIASES: Record<string, string> = {
  strength: 'STR',
  str: 'STR',
  dexterity: 'DEX',
  dex: 'DEX',
  constitution: 'CON',
  con: 'CON',
  intelligence: 'INT',
  int: 'INT',
  wisdom: 'WIS',
  wis: 'WIS',
  charisma: 'CHA',
  cha: 'CHA',
};

function normalizeAbility(raw: string): string {
  const k = raw.trim().toLowerCase();
  return ABILITY_ALIASES[k] ?? raw.toUpperCase().slice(0, 3);
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function numberOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** A structured damage list as text: as printed, or `forRoll`, so that the damage button reads each entry as one part. */
function formatDamageList(raw: unknown, forRoll = false): string {
  if (!Array.isArray(raw)) return '';
  const parts: string[] = [];
  for (const item of raw) {
    const o = asRecord(item);
    if (!o) continue;
    const expr =
      typeof o.expression === 'string'
        ? o.expression
        : typeof o.damage_dice === 'string'
          ? o.damage_dice
          : '';
    const type = typeof o.type === 'string' ? o.type : '';
    // "1d8+3 + 1d6" is all of this type here, but would read as two parts with the type behind it.
    const split = forRoll && type && (readDamageList(expr)?.length ?? 0) > 1 ? readDamageAmount(expr) : null;
    const bit = `${split ? damagePartAmount(split) : expr} ${type}`.trim();
    if (bit) parts.push(bit);
  }
  return parts.join(' + ');
}

function damagePartsFrom(raw: unknown): Array<{ formula: string; flat: number; type: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ formula: string; flat: number; type: string }> = [];
  for (const item of raw) {
    const o = asRecord(item);
    if (!o) continue;
    const expr =
      typeof o.expression === 'string'
        ? o.expression
        : typeof o.damage_dice === 'string'
          ? o.damage_dice
          : '';
    const type = typeof o.type === 'string' ? o.type.toLowerCase() : '';
    if (!expr.trim()) continue;
    // #1053: `flat` stays OUT of the dice formula, penalties included, so the resolver can apply
    // the campaign system's critical rule to the right half.
    const amount = readDamageAmount(expr);
    if (amount) out.push({ ...amount, type });
    else out.push({ formula: expr.trim(), flat: 0, type });
  }
  return out;
}

function rechargeFromUsage(raw: unknown): string {
  const u = asRecord(raw);
  if (!u) return '';
  const type = typeof u.type === 'string' ? u.type.toLowerCase() : '';
  if (type === 'recharge') {
    // Open5e's own `RECHARGE` type says `param` where the importer's shape says `min`.
    const min = numberOrNull(u.min ?? u.param);
    const max = numberOrNull(u.max) ?? 6;
    if (min !== null) return `recharge-${min}-${max}`;
  }
  const label = typeof u.label === 'string' ? u.label : '';
  const m = label.match(/Recharge\s+(\d+)(?:\s*[-\u2013]\s*(\d+))?/i);
  if (m) return `recharge-${m[1]}-${m[2] ?? 6}`;
  return '';
}

/**
 * Issue #1921: parse a per-day usage limit ("1/Day", "2/Day") into {@link ActionUses.max}.
 * The open5e importer already normalizes a structured `PER_DAY` usage limit into
 * `{ type: 'perDay', uses: N, label: 'N/Day' }` (open5e-importer.ts's `usageFrom`); the
 * `label` regex is the fallback for any other producer that only carries prose. Returns 0
 * (no per-day pool) for anything else, including a `recharge`-typed usage object.
 */
function usesMaxFromUsage(raw: unknown): number {
  const u = asRecord(raw);
  if (!u) return 0;
  // Floor and clamp into `ActionUses.max`'s domain (integer, 0–99). Statblock JSON is
  // external data — a compendium row, a DDB import, a homebrew paste — so `uses: 100`,
  // `uses: 2.5`, or a five-digit `N/Day` label are all reachable, and every one of them
  // makes `ActionSpec.parse` throw. That throw escapes `expandRawStatblockAction`, and its
  // callers can then keep the action only as text, or not at all. Degrading to a clamped
  // pool keeps the attack usable.
  const clamp = (n: number) => Math.max(0, Math.min(99, Math.floor(n)));
  const type = typeof u.type === 'string' ? u.type.toLowerCase() : '';
  if (type === 'perday') {
    const n = numberOrNull(u.uses ?? u.param);
    if (n !== null && n > 0) return clamp(n);
  }
  const label = typeof u.label === 'string' ? u.label : '';
  const m = label.match(/^\s*(\d+)\s*\/\s*Day\s*$/i);
  if (m) return clamp(Number(m[1]));
  return 0;
}

function savingThrowFrom(item: Record<string, unknown>, desc: string): { dc: number; ability: string } | null {
  // A dedicated, explicit opt-out signal (issue #1903 review, PR #1950 round 12 — replacing
  // round 10's overloading of `savingThrow: null`) means the caller has already determined
  // there is no confidently-resolvable save for this entry and does NOT want the free-text
  // `desc` scanned for a "DC N Ability" phrase either — DDB feature/spell descriptions very
  // commonly contain exactly that phrasing ("...must make a DC 13 Dexterity saving
  // throw..."), so without this escape hatch a caller's deliberate "leave this text-only"
  // decision (e.g. an unresolvable save ability, or an activation type with no representable
  // action-economy slot) could be silently overridden by the desc-regex fallback below,
  // resolving the entry against the wrong resource anyway.
  //
  // round 10 originally implemented this by treating an explicit `null` on `savingThrow` OR
  // `saving_throw` as the opt-out. That was too broad: those two keys are shared with OTHER
  // callers (open5e/pf2e importers spread raw statblock data verbatim into `dataJson`) that
  // may legitimately set one of them to `null` as "we didn't find a structured value here"
  // while still wanting `save_dc`/`dc` or the desc-regex fallback to run — round 10's guard
  // bailed on that case too, silently losing resolvability for compendium monster actions
  // whose only save-DC signal is in prose. A dedicated field name avoids colliding with
  // `savingThrow`/`saving_throw`'s existing, wider-audience semantics entirely.
  if (item.noSaveInference === true) return null;
  const direct = asRecord(item.savingThrow ?? item.saving_throw);
  if (direct) {
    const dc = numberOrNull(direct.dc);
    const ability = typeof direct.ability === 'string' ? normalizeAbility(direct.ability) : 'DEX';
    if (dc !== null) return { dc, ability };
  }
  const dc = numberOrNull(item.save_dc ?? item.dc);
  const abilityRaw =
    typeof item.save_ability === 'string'
      ? item.save_ability
      : typeof item.saving_throw_ability === 'string'
        ? item.saving_throw_ability
        : '';
  if (dc !== null) return { dc, ability: abilityRaw ? normalizeAbility(abilityRaw) : 'DEX' };
  const match = desc.match(/\bDC\s+(\d+)\s+(Strength|Dexterity|Constitution|Intelligence|Wisdom|Charisma|STR|DEX|CON|INT|WIS|CHA)\b/i);
  if (!match) return null;
  return { dc: Number(match[1]), ability: normalizeAbility(match[2]) };
}

function attackBonusFrom(item: Record<string, unknown>): number | null {
  return numberOrNull(item.attackBonus) ?? numberOrNull(item.attack_bonus) ?? numberOrNull(item.to_hit_mod) ?? null;
}

function costSlotForSource(source: string): string {
  if (source === 'reaction') return 'reaction';
  if (source === 'legendary') return 'legendary';
  // 'bonus' (issue #1903 review, PR #1950): a caller mapping a bonus-action-activated
  // feature (e.g. the D&D Beyond importer) needs its cost tracked against the DND5E_ACTION_ECONOMY
  // 'bonus' slot, not the default 'action' slot — otherwise resolving it would silently
  // consume the actor's action instead of their bonus action. No existing caller passed
  // 'bonus' before this, so adding the branch changes nothing for 'action'/'reaction'/'legendary'/'special'.
  if (source === 'bonus') return 'bonus';
  return 'action';
}

/** What using the action costs. A legendary action can cost more than one ("Costs 2 Actions"). */
function costFrom(item: Record<string, unknown>, source: string): ActionCost {
  const slot = costSlotForSource(source);
  const count = source === 'legendary' ? (numberOrNull(item.legendaryActionCost ?? item.legendary_action_cost) ?? 1) : 1;
  const cost = ActionCost.safeParse({ slot, count: Math.max(1, count) });
  return cost.success ? cost.data : { slot, count: 1 };
}

/**
 * Whether the text aims a save at one creature ("one creature it can see within 10 feet"). Only the
 * text up to the sentence with the DC counts. Anything else may be an area, where the table chooses.
 */
function savesOneTarget(desc: string): boolean {
  const dc = /\bDC\s*\d+/i.exec(desc);
  if (!dc) return false;
  const end = desc.indexOf('.', dc.index);
  const text = end < 0 ? desc : desc.slice(0, end);
  return (
    /\bone (?:[\w'-]+ ){0,3}?(?:creature|target|humanoid|enemy)\b/i.test(text) &&
    !/\b(?:each|every|all|any|creatures|targets of|or more|up to)\b/i.test(text)
  );
}

/** Expand one raw statblock action into a {@link CharacterAction} with optional spec. */
export function expandRawStatblockAction(raw: unknown, source: string, ruleSystem = ''): CharacterAction {
  const item = asRecord(raw) ?? {};
  const name = typeof item.name === 'string' ? item.name.trim().slice(0, 120) : 'Action';
  const desc =
    typeof item.desc === 'string'
      ? item.desc
      : typeof item.description === 'string'
        ? item.description
        : typeof item.text === 'string'
          ? item.text
          : '';
  const kind =
    source === 'legendary'
      ? 'legendary'
      : source === 'reaction'
        ? 'reaction'
        : source === 'action'
          ? 'action'
          : source.slice(0, 40);

  const attackBonus = attackBonusFrom(item);
  const damageText = formatDamageList(item.damage, true);
  const damageParts = damagePartsFrom(item.damage);
  const save = savingThrowFrom(item, desc);
  const recharge = rechargeFromUsage(item.usage);
  // Issue #1921: a per-day usage ("1/Day") and a recharge condition are mutually exclusive
  // in practice (a statblock action carries at most one usage note), but nothing stops both
  // parsers from matching the same raw `usage` object — `usesMaxFromUsage` only fires for
  // `perDay`/`N/Day` shapes, `rechargeFromUsage` only for `recharge`/`Recharge N-M` shapes,
  // so passing both through untouched below is safe either way.
  const usesMax = usesMaxFromUsage(item.usage);
  const usesSpec = recharge || usesMax > 0 ? { recharge, ...(usesMax > 0 ? { max: usesMax } : {}) } : {};

  let spec: ActionSpec | undefined;
  let toHit = '';
  const damage = damageText;
  const targetAc = 'AC';

  if (attackBonus !== null) {
    toHit = attackBonus >= 0 ? `+${attackBonus}` : String(attackBonus);
    const outcomes =
      damageParts.length > 0
        ? { hit: { damage: damageParts.map((p) => ({ formula: p.formula, flat: p.flat, type: p.type })) } }
        : {};
    spec = ActionSpec.parse({
      mode: 'attack',
      attack: { bonus: toHit },
      cost: costFrom(item, source),
      uses: usesSpec,
      targets: { count: 1, allow: 'enemy' },
      outcomes,
      provenance: { ruleSystem, source: 'statblock' },
    });
  } else if (save) {
    const outcomes =
      damageParts.length > 0
        ? {
            failure: { damage: damageParts.map((p) => ({ formula: p.formula, flat: p.flat, type: p.type })) },
            success: { halfDamage: true },
          }
        : {};
    spec = ActionSpec.parse({
      mode: 'save',
      save: { ability: save.ability, dc: { kind: 'fixed', dc: save.dc } },
      cost: costFrom(item, source),
      uses: usesSpec,
      targets: { count: savesOneTarget(desc) ? 1 : 0, allow: 'enemy' },
      outcomes,
      provenance: { ruleSystem, source: 'statblock' },
    });
  }

  if (spec && !isResolvableSpec(spec)) spec = undefined;

  return CharacterAction.parse({
    name: name || 'Action',
    kind,
    toHit,
    damage,
    targetAc,
    notes: desc.slice(0, 500),
    ...(spec ? { spec } : {}),
  });
}

interface MappedStatblock {
  armorClass?: unknown;
  hitPoints?: unknown;
  abilityScores?: Record<string, unknown>;
  abilityRepresentation?: 'score' | 'modifier' | 'native';
  actions?: unknown;
  reactions?: unknown;
  legendaryActions?: unknown;
  specialAbilities?: unknown;
}

/** A monster's action sections, in the order combat lists them. */
function statblockActionSections(mapped: MappedStatblock, data: Record<string, unknown>): Array<[source: string, raw: unknown]> {
  return [
    ['action', mapped.actions ?? data.actions],
    ['reaction', mapped.reactions ?? data.reactions],
    ['legendary', mapped.legendaryActions ?? data.legendary_actions ?? data.legendaryActions],
    ['special', mapped.specialAbilities ?? data.special_abilities ?? data.specialAbilities],
  ];
}

/** An action with a value past the action limits stays listed as text, so it can't take the others down with it. */
function expandOrKeepAsText(raw: unknown, source: string, ruleSystem: string): CharacterAction {
  try {
    return expandRawStatblockAction(raw, source, ruleSystem);
  } catch {
    return copyStatblockAction(raw, source, ruleSystem).action;
  }
}

/** Expand all action sections from a monster `dataJson` via the campaign adapter. */
export function expandStatblockActions(
  data: Record<string, unknown>,
  adapter: { mapStatblock: (d: Record<string, unknown>) => MappedStatblock },
  ruleSystem = '',
): CharacterAction[] {
  const out: CharacterAction[] = [];
  for (const [source, raw] of statblockActionSections(adapter.mapStatblock(data), data)) {
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      out.push(expandOrKeepAsText(item, source, ruleSystem));
      if (out.length >= 50) break;
    }
  }
  return out.slice(0, 50);
}

// ---------------------------------------------------------------------------
// Compendium → campaign library copy (issue #2229)
// ---------------------------------------------------------------------------

/** Mapped fields {@link statblockFromRuleEntry} stores; every other mapped field is reported. */
const COPIED_MAPPED_FIELDS = new Set([
  'armorClass',
  'hitPoints',
  'abilityScores',
  'abilityRepresentation',
  // These are also in abilityScores, where they are reported.
  'abilityBonuses',
  'actions',
  'reactions',
  'legendaryActions',
  'specialAbilities',
]);

function hasContent(v: unknown): boolean {
  if (v === null || v === undefined || v === false) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.some(hasContent);
  if (typeof v === 'object') return Object.values(v).some(hasContent);
  return true;
}

/** Printed as one plain roll: "1d6", "1d6+7 B", "2d8 fire damage". Anything else stays text. */
const PLAIN_DAMAGE =
  /^(\d+d\d+(?:\s*[+-]\s*\d+)?)(?:\s+(B|P|S|bludgeoning|piercing|slashing|acid|cold|electricity|fire|force|lightning|necrotic|poison|psychic|radiant|sonic|thunder)(?:\s+damage)?)?$/i;
export const DAMAGE_LETTERS: Record<string, string> = { b: 'bludgeoning', p: 'piercing', s: 'slashing' };

/** Action fields that carry no rules: importer bookkeeping, and the caller's own opt-out flag. */
const ACTION_BOOKKEEPING = ['id', 'key', 'slug', 'order_in_statblock', 'crossreferences', 'noSaveInference'];
const ORDINARY_ACTION_TYPES = new Set(['', 'ACTION', 'REACTION', 'LEGENDARY_ACTION']);

/** "attack_type" / "attackType" → "Attack type". */
function fieldLabel(key: string): string {
  const words = key.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A value that can be written out as text; null for nested data. */
function plainText(v: unknown): string | null {
  if (Array.isArray(v)) return v.every((x) => plainText(x) !== null && !Array.isArray(x)) ? v.filter(hasContent).join(', ') : null;
  return typeof v === 'object' && v !== null ? null : String(v ?? '').trim();
}

/** Whether every part of a structured damage list is one {@link damagePartsFrom} reads in full. */
function readsDamageList(raw: unknown[]): boolean {
  return raw.filter(hasContent).every((part) => {
    const o = asRecord(part);
    if (!o || !hasContent(o.expression ?? o.damage_dice)) return false;
    return Object.entries(o).every(([k, v]) => !hasContent(v) || (['expression', 'damage_dice', 'type'].includes(k) && typeof v === 'string'));
  });
}

/** Whether Open5e names a type of damage for this attack without the dice for it. */
function namesDamageWithoutDice(attacks: unknown): boolean {
  return (Array.isArray(attacks) ? attacks : []).some((raw) => {
    const attack = asRecord(raw) ?? {};
    return ['', 'extra_'].some((part) => hasContent(attack[`${part}damage_type`]) && !(attack[`${part}damage_die_count`] && attack[`${part}damage_die_type`]));
  });
}

/** What the source says a successful save does to the damage; null when it says nothing. */
function damageOnSuccess(records: Array<Record<string, unknown> | null>): 'half' | 'none' | 'unclear' | null {
  for (const record of records) {
    for (const [key, value] of Object.entries(record ?? {})) {
      if (!/success|half/i.test(key) || value === null || value === undefined || value === '') continue;
      if (value === true && /half/i.test(key)) return 'half';
      const words = plainText(value) ?? JSON.stringify(value);
      const none = /^(none|no|nothing|false|negate[sd]?)\b/i.test(words);
      const half = /\bhalf\b/i.test(words);
      return none === half ? 'unclear' : half ? 'half' : 'none';
    }
  }
  return null;
}

/**
 * One compendium action as a library action, keeping its full rules text. A field that has no
 * place of its own is written into the notes; one that cannot be written as text is in `unread`.
 */
function copyStatblockAction(
  raw: unknown,
  source: string,
  ruleSystem: string,
): { action: CharacterAction; shortened: boolean; rollByHand: boolean; unread: string[] } {
  // Some systems (Starforged) list features and tactics as plain sentences.
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const original = asRecord(raw) ?? { name: text, desc: text };
  const item = { ...original };
  const read = new Set(ACTION_BOOKKEEPING);
  // Limits the action has no working field for go in front of its text, so they stay visible.
  const limits: string[] = [];
  const extras: string[] = [];
  const unread: string[] = [];
  const keep = (field: string, value: unknown) => {
    const plain = plainText(value);
    if (plain === null) unread.push(field);
    else extras.push(`${field}: ${plain}`);
  };

  if (typeof item.name === 'string') read.add('name');
  const descKey = ['desc', 'description', 'text'].find((k) => typeof item[k] === 'string' && hasContent(item[k]));
  const desc = descKey ? (item[descKey] as string) : '';
  for (const key of ['desc', 'description', 'text']) if (item[key] === desc) read.add(key);
  item.desc = desc;

  // Attack bonus: the structured fields, or a plain "+11". A bare `bonus` counts only beside damage.
  const attackKeys = ['attackBonus', 'attack_bonus', 'to_hit_mod', 'attack', 'toHit', 'to_hit', ...(hasContent(item.damage) ? ['bonus'] : [])];
  if (attackBonusFrom(item) === null) {
    const plain = attackKeys.map((k) => plainText(item[k])).find((v) => v && /^[+-]?\d{1,3}$/.test(v));
    if (plain) item.attackBonus = Number(plain);
  }
  const attackBonus = attackBonusFrom(item);
  for (const key of attackKeys) if (attackBonus !== null && numberOrNull(item[key]) === attackBonus) read.add(key);

  // Older layouts split one roll over several fields. Join them only when the result is one plain roll.
  if (!Array.isArray(item.damage)) {
    const [dice, bonus, type] = [
      ['damage', 'damage_dice', 'damageDice'],
      ['damage_bonus', 'damageBonus'],
      ['damage_type', 'damageType'],
    ].map((keys) => keys.find((k) => hasContent(item[k])));
    const flat = bonus ? numberOrNull(item[bonus]) : 0;
    const roll = [
      `${dice ? plainText(item[dice]) : ''}${flat ? `${flat < 0 ? '-' : '+'}${Math.abs(flat)}` : ''}`,
      type ? plainText(item[type]) : '',
    ].filter(Boolean).join(' ');
    if (dice && flat !== null && PLAIN_DAMAGE.test(roll)) {
      item.damage = roll;
      for (const key of [dice, bonus, type]) if (key) read.add(key);
    }
  }

  // Damage: a structured list, or text. Text that is not one plain roll is kept as printed.
  let damageText = '';
  if (Array.isArray(item.damage)) {
    if (readsDamageList(item.damage)) read.add('damage');
  } else if (hasContent(item.damage) && plainText(item.damage) !== null) {
    read.add('damage');
    const printed = plainText(item.damage)!;
    const roll = printed.match(PLAIN_DAMAGE);
    if (roll) item.damage = [{ expression: roll[1], type: DAMAGE_LETTERS[roll[2]?.toLowerCase()] ?? roll[2] ?? '' }];
    else damageText = printed;
  }

  // Saving throw. Without an ability the shared reader assumes Dexterity, so keep such a DC as text.
  const saveKeys = ['savingThrow', 'saving_throw', 'save_dc', 'dc', 'save_ability', 'saving_throw_ability'];
  const save = savingThrowFrom({ ...item, noSaveInference: false }, '');
  const saveAbility = [asRecord(item.savingThrow ?? item.saving_throw)?.ability, item.save_ability, item.saving_throw_ability].find(
    (v): v is string => typeof v === 'string' && v.trim() !== '',
  );
  if (save) {
    for (const key of saveKeys) {
      read.add(key);
      if (!saveAbility) delete item[key];
      for (const [part, value] of Object.entries(asRecord(original[key]) ?? {})) {
        const used = part === 'dc' || (part === 'ability' && typeof value === 'string');
        if (!used && hasContent(value)) keep(`Saving throw ${fieldLabel(part).toLowerCase()}`, value);
      }
    }
  }

  const usage = hasContent(item.usage) ? item.usage : item.usage_limits;
  item.usage = usage;
  const recharge = rechargeFromUsage(usage).match(/^recharge-(\d+)-(\d+)$/);
  const label = asRecord(usage)?.label;
  const usageText =
    typeof usage === 'string'
      ? usage.trim()
      : typeof label === 'string' && label.trim()
        ? label.trim()
        : recharge
          ? `Recharge ${recharge[1] === recharge[2] ? recharge[1] : `${recharge[1]}\u2013${recharge[2]}`}`
          : '';
  if (hasContent(original.usage)) read.add('usage_limits');
  if (usageText) read.add('usage').add('usage_limits');

  let shortened = false;
  let action: CharacterAction;
  try {
    action = expandRawStatblockAction(item, source, ruleSystem);
  } catch {
    // Dice or damage text beyond the action's limits: keep the name and the rules text.
    action = expandRawStatblockAction({ name: item.name, noSaveInference: true }, source, ruleSystem);
    shortened = true;
    if (attackBonus !== null) extras.push(`Attack bonus: ${attackBonus}`);
    damageText = formatDamageList(item.damage) || damageText;
  }
  if (typeof item.name === 'string' && item.name.trim().length > action.name.length) shortened = true;
  // A one-click roll must not leave damage out, so the DM rolls when some of it is not known.
  const { spec } = action;
  const saveObjects = [original.savingThrow, original.saving_throw, original.dc].map(asRecord);
  const success = spec?.outcomes.success;
  const onSuccess = success?.halfDamage ? damageOnSuccess([...saveObjects, original]) : null;
  const statesDamage = ([key, value]: [string, unknown]) => /damage/i.test(key) && !/success|half/i.test(key) && hasContent(value);
  const rollByHand =
    spec !== undefined &&
    (damageText !== '' ||
      Object.entries(original).some((field) => statesDamage(field) && !read.has(field[0])) ||
      saveObjects.some((o) => Object.entries(o ?? {}).some(statesDamage)) ||
      onSuccess === 'unclear' ||
      (spec.mode === 'attack' &&
        (namesDamageWithoutDice(original.attacks) || (!spec.outcomes.hit?.damage?.length && /\d+d\d+[^.]*\bdamage\b/i.test(desc)))));
  if (rollByHand) action = { ...action, spec: undefined };
  else if (spec && success && onSuccess === 'none') {
    action = { ...action, spec: { ...spec, outcomes: { ...spec.outcomes, success: { ...success, halfDamage: false } } } };
  }
  if (damageText) {
    if (CharacterAction.shape.damage.safeParse(damageText).success) action.damage = damageText;
    else extras.push(`Damage: ${damageText}`);
  }

  const actionType = plainText(original.action_type ?? original.actionType);
  if (actionType !== null && (ORDINARY_ACTION_TYPES.has(actionType) || actionType === 'BONUS_ACTION')) {
    read.add('action_type').add('actionType');
    if (actionType === 'BONUS_ACTION') limits.push('Bonus action');
  } else if (hasContent(original.action_type)) read.add('actionType');
  if (typeof original.limited_to_form === 'string' && original.limited_to_form.trim()) {
    read.add('limited_to_form');
    limits.push(original.limited_to_form.trim());
  }
  if (usageText && !(action.spec?.uses.max || action.spec?.uses.recharge)) limits.push(usageText);
  const cost = numberOrNull(item.legendaryActionCost ?? item.legendary_action_cost);
  if (cost !== null) read.add('legendaryActionCost').add('legendary_action_cost');
  if (cost !== null && cost > 1) {
    limits.push(`Costs ${cost} legendary actions`);
  }
  if (save && action.spec?.mode !== 'save' && !new RegExp(`\\bDC\\s*${save.dc}\\b`, 'i').test(desc)) {
    limits.push(['DC', save.dc, saveAbility, 'save'].filter(Boolean).join(' '));
  }
  // Open5e's nested attacks repeat what the rules text says (reach, range, dice).
  if (desc) read.add('attacks');

  for (const [key, value] of Object.entries(original)) {
    if (!read.has(key) && hasContent(value)) keep(fieldLabel(key), value);
  }

  const notes = [[limits.length ? `(${limits.join('; ')})` : '', desc].filter(Boolean).join(' '), ...extras].filter(Boolean).join('\n');
  if (notes.length > STATBLOCK_ACTION_NOTES_MAX) shortened = true;
  return { action: { ...action, notes: notes.slice(0, STATBLOCK_ACTION_NOTES_MAX) }, shortened, rollByHand, unread };
}

/**
 * Convert a compendium monster's `dataJson` into a library statblock, using the campaign's
 * rule-system adapter. Nothing is invented: a value the source lacks stays blank, and
 * everything that did not fit is listed in `notCopied`.
 */
export function statblockFromRuleEntry(
  data: Record<string, unknown>,
  adapter: {
    mapStatblock: (d: Record<string, unknown>) => MappedStatblock;
    monsterHitPoints: (d: Record<string, unknown>) => number | null;
    characterSheet?: { abilityFields: ReadonlyArray<{ key: string }> };
  },
  ruleSystem = '',
): { statblock: CombatantStatblock; notCopied: StatblockCopyGap[] } {
  const notCopied: StatblockCopyGap[] = [];
  const gap = (field: string, reason: StatblockCopyGap['reason'], value?: string) => {
    if (!notCopied.some((g) => g.field === field && g.reason === reason)) notCopied.push({ field, reason, ...(value ? { value } : {}) });
  };
  // A blank number is either absent from the source, or there in a form a statblock cannot hold.
  // Some adapters turn an unusable value into nothing, so also look at the source keys they read.
  const blank = (field: string, value: unknown, ...sourceKeys: string[]) => {
    const present = [value, ...sourceKeys.filter((k) => read.has(k)).map((k) => data[k])].find(hasContent);
    if (present === undefined) gap(field, 'missing');
    else gap(field, 'unstorable', (plainText(present) ?? JSON.stringify(present)).slice(0, 80));
  };

  // Record which source fields the adapter looks at, so the rest can be reported.
  const read = new Set<string>();
  const tracked = new Proxy(data, {
    get(target, key) {
      if (typeof key === 'string') read.add(key);
      return Reflect.get(target, key) as unknown;
    },
  });
  const mapped = adapter.mapStatblock(tracked);

  const acValue = numberOrNull(mapped.armorClass);
  const ac = CombatantStatblock.shape.ac.safeParse(acValue);
  if (acValue === null || !ac.success) blank('armorClass', mapped.armorClass, 'armorClass', 'armor_class', 'ac');

  const hp = CombatantStatblock.shape.hp.safeParse(adapter.monsterHitPoints(tracked));
  if (!hp.success || hp.data === null) blank('hitPoints', mapped.hitPoints, 'hitPoints', 'hit_points', 'hp');

  const abilityScores: Record<string, number> = {};
  let unreadable = false;
  const knownAbilities = adapter.characterSheet && new Set(adapter.characterSheet.abilityFields.map((f) => f.key));
  for (const [key, raw] of Object.entries(mapped.abilityScores ?? {})) {
    const value = numberOrNull(raw);
    if (value === null) {
      if (hasContent(raw)) blank(key, raw);
      unreadable ||= hasContent(raw);
      continue;
    }
    const ability = ABILITY_ALIASES[key.toLowerCase()] ?? key.toUpperCase();
    // Adapters also fold initiative inputs (PF2e Perception) into this map.
    if (knownAbilities && !knownAbilities.has(ability)) gap(key, 'unsupported');
    // Library statblocks hold scores, so a published modifier becomes the score that yields it.
    else abilityScores[ability] = Math.trunc(mapped.abilityRepresentation === 'modifier' ? 10 + 2 * value : value);
  }
  if (Object.keys(abilityScores).length === 0 && !unreadable) gap('abilityScores', 'missing');

  const actions: CharacterAction[] = [];
  const seen = new Set<unknown>();
  for (const [source, raw] of statblockActionSections(mapped, tracked)) {
    if (!hasContent(raw) || seen.has(raw)) continue;
    seen.add(raw);
    // Some sources publish the whole section as one block of text.
    const items = Array.isArray(raw) ? raw : [typeof raw === 'string' ? { name: 'Attacks', desc: raw } : raw];
    for (const item of items) {
      if (!hasContent(item)) continue;
      const { action, shortened, rollByHand, unread } = copyStatblockAction(item, source, ruleSystem);
      if (actions.length >= 50) gap(`action: ${action.name}`, 'unsupported');
      else {
        actions.push(action);
        if (shortened) gap(`action: ${action.name}`, 'shortened');
        if (rollByHand) gap(`action: ${action.name}`, 'rollByHand');
        for (const field of unread) gap(`action: ${action.name} (${field})`, 'unsupported');
      }
    }
  }

  for (const [field, value] of Object.entries(mapped)) {
    if (!COPIED_MAPPED_FIELDS.has(field) && hasContent(value)) gap(field, 'unsupported');
  }
  for (const [field, value] of Object.entries(data)) {
    if (!read.has(field) && hasContent(value)) gap(field, 'unsupported');
  }

  return {
    statblock: CombatantStatblock.parse({
      ac: ac.success ? ac.data : null,
      hp: hp.success ? hp.data : null,
      abilityScores,
      actions,
    }),
    notCopied,
  };
}

/** Read actions from an inline combatant statblock (manual / library snapshot). */
export function combatantActionsFromStatblock(statblock: CombatantStatblock | null | undefined): CharacterAction[] {
  if (!statblock) return [];
  return statblock.actions.slice(0, 50);
}
