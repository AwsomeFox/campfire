/**
 * Compendium / rule-pack + rule-SYSTEM metadata. The domain types themselves
 * (RulePack, RuleEntry, RuleEntryType, RulePackInstall, RulePackInstallSource,
 * RulePackInstallSection, OsrInstallSystem) live in @campfire/schema — import
 * those directly.
 *
 * This module is the single web-side source of truth (#347/#348) mapping each
 * installable rule SOURCE to: its display name + license + blurb, the section
 * checkboxes valid for THAT source, and the pack slug the importer installs it
 * under. What Campfire works out for a system is not written here: rulesetSupport()
 * asks its adapter. RulePacksCard (install picker), the campaign wizard and campaign
 * settings all consume it so the copy stays consistent.
 *
 * It is deliberately SOURCE-AWARE and resilient (#346 wires the real upstream
 * sources in parallel): the section vocabulary per source mirrors the server's
 * RulesService.SECTIONS_BY_SOURCE, and SOURCES_REQUIRING_URL mirrors the
 * server's dead/absent-default gate — a source that needs a mirror URL is
 * surfaced honestly with a URL field rather than a broken install button.
 */
import type { TFunction } from 'i18next';
import type { RulePackInstallSection, RulePackInstallSource, OsrInstallSystem, CustomMechanicsProfile, RuleSystemAdapter } from '@campfire/schema';
import {
  ddbImportSupported,
  DND5E_ADAPTER_ID,
  hasCriticalHitsForAdapter,
  hasInitiativeRollForAdapter,
  hasNeutralD20ChecksForAdapter,
  hpModelForAdapter,
  isRegisteredRuleSystemSlug,
  OPEN_LEGEND_PACK_SLUG,
  PF2E_PACK_SLUG,
  SF2E_PACK_SLUG,
  PF1E_PACK_SLUG,
  PF1E_ADAPTER_ID,
  resolverImplementsSystemMath,
  STARFINDER_ADAPTER_ID,
  ruleSystemAdapter,
} from '@campfire/schema';

/** The Open5e/5e-shaped section list — kept for callers that only need the 5e vocabulary. */
export const RULE_SECTIONS = ['spells', 'monsters', 'items', 'conditions', 'classes', 'races', 'feats'] as const;
export type RuleSection = (typeof RULE_SECTIONS)[number];

/** Display label for every member of the RulePackInstallSection union. */
export const SECTION_LABELS: Record<RulePackInstallSection, string> = {
  spells: 'Spells',
  monsters: 'Monsters',
  items: 'Items',
  conditions: 'Conditions',
  classes: 'Classes',
  races: 'Races',
  feats: 'Feats',
  // Open5e mundane gear (issue #2096) — distinct from `items`, which is that API's
  // magic-item list.
  weapons: 'Weapons',
  armor: 'Armor',
  equipment: 'Equipment',
  starships: 'Starships',
  vehicles: 'Vehicles',
  creatures: 'Creatures',
  ancestries: 'Ancestries',
  backgrounds: 'Backgrounds',
  hazards: 'Hazards',
  deities: 'Deities',
  rituals: 'Rituals',
  planes: 'Planes',
  curses: 'Curses',
  diseases: 'Diseases',
  banes: 'Banes',
  boons: 'Boons',
  // Datasworn / Ironsworn: Starforged (issue #405)
  npcs: 'NPCs',
  assets: 'Assets',
  moves: 'Moves',
  oracles: 'Oracles',
  truths: 'Truths',
};

/** Human label for a section name (falls back to a title-cased raw value for anything unknown). */
export function sectionLabel(section: string): string {
  return SECTION_LABELS[section as RulePackInstallSection] ?? section.charAt(0).toUpperCase() + section.slice(1);
}

/**
 * Sources whose default upstream API is dead/placeholder or absent (tracked in #346) and
 * therefore require the admin to pass an explicit mirror/self-hosted `url`. Mirrors the
 * server's RulesService.SOURCES_REQUIRING_URL — the single gate. When #346 validates a live
 * default for one of these, delete it from this set (a one-line change) and it becomes a
 * plain one-click install.
 */
export const SOURCES_REQUIRING_URL = new Set<RulePackInstallSource>(['pf1e', 'starfinder', 'archmage', 'osr']);

export interface OsrVariantMeta {
  value: OsrInstallSystem;
  label: string;
  /** Pack slug this variant installs under (== OsrSource.systemSlug server-side). */
  slug: string;
  license: string;
}

/** The OSR retroclone variants the single `osr` importer can install under (issue #345). */
export const OSR_VARIANTS: OsrVariantMeta[] = [
  { value: 'basic-fantasy', label: 'Basic Fantasy RPG', slug: 'basic-fantasy', license: 'CC-BY-SA-4.0' },
  { value: 'osric', label: 'OSRIC', slug: 'osric', license: 'OGL 1.0a' },
  { value: 'swords-wizardry', label: 'Swords & Wizardry', slug: 'swords-wizardry', license: 'OGL 1.0a' },
  { value: 'labyrinth-lord', label: 'Labyrinth Lord', slug: 'labyrinth-lord', license: 'OGL 1.0a' },
  { value: 'old-school-essentials', label: 'Old-School Essentials', slug: 'old-school-essentials', license: 'OGL 1.0a' },
];

export interface RuleSystemMeta {
  /** Install-endpoint `source` key. */
  source: RulePackInstallSource;
  /** Display name shown in pickers. */
  label: string;
  /** Upstream + license label. */
  license: string;
  /** One-line description of the system / its content. */
  blurb: string;
  /** Section checkboxes valid for THIS source (mirrors server SECTIONS_BY_SOURCE). */
  sections: RulePackInstallSection[];
  /**
   * Pack slug the importer installs this system under — what a campaign's `ruleSystem`
   * holds, so an installed pack can be matched back to its system. For OSR this is the
   * default (basic-fantasy) variant; use `osrVariants` for the full set.
   */
  packSlug: string;
  /** Whether this source needs an explicit mirror URL (see SOURCES_REQUIRING_URL). */
  requiresUrl: boolean;
  /** OSR only: the retroclone variant sub-select. */
  osrVariants?: OsrVariantMeta[];
}

const FIVE_E_SECTIONS: RulePackInstallSection[] = ['spells', 'monsters', 'items', 'conditions', 'classes', 'races', 'feats'];
/**
 * Open5e only (issue #2096). Its `items` section maps to the API's /magicitems/ path, so
 * mundane gear needs the two extra sections the Open5e importer added. Deliberately NOT
 * folded into FIVE_E_SECTIONS: that list is shared with Pathfinder 1e, whose importer has
 * no weapons/armor sections and would 400 on either.
 */
const OPEN5E_SECTIONS: RulePackInstallSection[] = [...FIVE_E_SECTIONS, 'weapons', 'armor'];
const AON_SECTIONS: RulePackInstallSection[] = [
  'creatures',
  'spells',
  'equipment',
  'feats',
  'ancestries',
  'classes',
  'backgrounds',
  'conditions',
  'vehicles',
  'hazards',
  'deities',
  'rituals',
  'planes',
  'curses',
  'diseases',
];

/**
 * Every installable rule system, in picker order. `sections` mirror the server's
 * RulesService.SECTIONS_BY_SOURCE exactly (a section the server would 400 is never
 * offered). The back-compat-only `other` placeholder source is intentionally omitted —
 * it isn't a user-facing system.
 */
export const RULE_SYSTEMS: RuleSystemMeta[] = [
  {
    source: 'open5e',
    label: 'D&D 5e SRD',
    license: 'Open5e · OGL 1.0a',
    blurb: 'The D&D 5e System Reference Document pulled from the open Open5e API.',
    sections: OPEN5E_SECTIONS,
    packSlug: 'open5e-srd',
    requiresUrl: SOURCES_REQUIRING_URL.has('open5e'),
  },
  {
    source: 'pf2e',
    label: 'Pathfinder 2e',
    license: 'Archives of Nethys · ORC / OGL',
    blurb: 'Open rules and setting reference content from Archives of Nethys. Adventure, scenario, and story publications are excluded.',
    sections: AON_SECTIONS,
    packSlug: PF2E_PACK_SLUG,
    requiresUrl: SOURCES_REQUIRING_URL.has('pf2e'),
  },
  {
    source: 'sf2e',
    label: 'Starfinder 2e',
    license: 'Archives of Nethys · ORC / OGL',
    blurb: 'Open rules and setting reference content from Archives of Nethys. Adventure, scenario, and story publications are excluded.',
    sections: AON_SECTIONS,
    packSlug: SF2E_PACK_SLUG,
    requiresUrl: SOURCES_REQUIRING_URL.has('sf2e'),
  },
  {
    source: 'pf1e',
    label: 'Pathfinder 1e SRD',
    license: 'OGL 1.0a',
    blurb: 'The Pathfinder 1e (3.x-lineage) System Reference Document.',
    sections: FIVE_E_SECTIONS,
    packSlug: PF1E_PACK_SLUG,
    requiresUrl: SOURCES_REQUIRING_URL.has('pf1e'),
  },
  {
    source: 'starfinder',
    label: 'Starfinder 1e',
    license: 'OGL 1.0a',
    blurb: 'Starfinder 1e SRD — science-fantasy, adds equipment, starships and vehicles.',
    sections: ['spells', 'monsters', 'equipment', 'conditions', 'classes', 'races', 'feats', 'starships', 'vehicles'],
    packSlug: STARFINDER_ADAPTER_ID, // 'starfinder-1e'
    requiresUrl: SOURCES_REQUIRING_URL.has('starfinder'),
  },
  {
    source: 'archmage',
    label: '13th Age (Archmage SRD)',
    license: 'OGL 1.0a',
    blurb: 'The 13th Age / Archmage Engine SRD — monsters and conditions.',
    sections: ['monsters', 'conditions'],
    packSlug: 'archmage-srd',
    requiresUrl: SOURCES_REQUIRING_URL.has('archmage'),
  },
  {
    source: 'open-legend',
    label: 'Open Legend',
    license: 'Community codex · OGL',
    blurb: 'Open Legend — attribute-driven, classless; adds banes, boons and feats.',
    // Mirrors the server's SECTIONS_BY_SOURCE['open-legend'] (ALL_OPEN_LEGEND_SECTIONS) exactly —
    // the only three sections that exist as open data. Offering creatures/items here made the
    // one-click install 400 before any job enqueued (issue #380).
    sections: ['boons', 'banes', 'feats'],
    packSlug: OPEN_LEGEND_PACK_SLUG,
    requiresUrl: SOURCES_REQUIRING_URL.has('open-legend'),
  },
  {
    source: 'osr',
    label: 'OSR retroclones',
    license: 'Per-variant (CC-BY-SA / OGL)',
    blurb: 'Old-school B/X retroclones — pick a variant below.',
    sections: ['monsters', 'spells', 'items', 'conditions'],
    packSlug: 'basic-fantasy',
    requiresUrl: SOURCES_REQUIRING_URL.has('osr'),
    osrVariants: OSR_VARIANTS,
  },
  {
    source: 'cepheus',
    label: 'Cepheus Engine SRD',
    license: 'orffen/cepheus-srd · OGL 1.0a',
    blurb: 'Cepheus Engine — a Classic-Era 2D6 science-fiction SRD, imported as section-level rules text from its mdBook Markdown.',
    // Cepheus imports the whole SRD; its mdBook "books" are not a per-statblock section
    // filter (the server rejects a foreign `sections` value), so the picker offers no
    // section checkboxes — mirroring RulesService.SECTIONS_BY_SOURCE['cepheus'].
    sections: [],
    packSlug: 'cepheus-srd',
    requiresUrl: SOURCES_REQUIRING_URL.has('cepheus'),
  },
  {
    source: 'datasworn',
    label: 'Ironsworn: Starforged',
    license: 'datasworn · CC-BY-4.0',
    blurb:
      'Ironsworn: Starforged via the canonical datasworn dataset — a PbtA sci-fi reference pack. ' +
      'NPCs import as statblocks; assets, moves, oracles and truths import as reference sections.',
    sections: ['npcs', 'assets', 'moves', 'oracles', 'truths'],
    packSlug: 'ironsworn-starforged',
    requiresUrl: SOURCES_REQUIRING_URL.has('datasworn'),
  },
];

/** Metadata for an install source, or undefined for a non-picker source ('other'). */
export function ruleSystemBySource(source: RulePackInstallSource): RuleSystemMeta | undefined {
  return RULE_SYSTEMS.find((s) => s.source === source);
}

/**
 * Helper to resolve the rule system adapter for a campaign object, including its
 * optional custom mechanics profile (issue #2003).
 */
export function ruleSystemAdapterForCampaign(
  campaign?: { ruleSystem?: string | null; customMechanicsProfile?: CustomMechanicsProfile | null } | null,
): RuleSystemAdapter {
  return ruleSystemAdapter(campaign?.ruleSystem, campaign?.customMechanicsProfile);
}

/** A part of the game that differs between rule systems. The names are texts under `common.rulesetSupport.parts`. */
export type RulesetPart =
  | 'initiative'
  | 'checks'
  | 'skills'
  | 'saves'
  | 'attacks'
  | 'criticalHits'
  | 'attackBonuses'
  | 'turnActions'
  | 'spellSlots'
  | 'rests'
  | 'dying'
  | 'levelDue'
  | 'difficulty';

export interface RulesetSupport {
  /** The game has no rules of its own in Campfire, so it counts as in D&D 5e. */
  usesDnd5e: boolean;
  worksOut: RulesetPart[];
  byHand: RulesetPart[];
}

/** Their adapters count experience points with the table of D&D 3.5, which asks for fewer than these games do. */
const OTHER_XP_TABLE = [PF1E_ADAPTER_ID, STARFINDER_ADAPTER_ID];

/**
 * What Campfire works out for a rule system and what people do or check by hand. Every answer
 * comes from the adapter, so this changes with the code; only {@link OTHER_XP_TABLE} is a list.
 * A part is "by hand" too when Campfire shows a general number that is not this game's rule,
 * such as a flat +2 for a trained save.
 */
export function rulesetSupport(
  ruleSystem?: string | null,
  customMechanicsProfile?: CustomMechanicsProfile | null,
): RulesetSupport {
  const adapter = ruleSystemAdapter(ruleSystem, customMechanicsProfile);
  const d20Checks = hasNeutralD20ChecksForAdapter(adapter);
  const fullyChecked = resolverImplementsSystemMath(adapter);
  const hasTurns = hasInitiativeRollForAdapter(adapter);
  // Checks and initiative are d20 plus the ability. That is not the check of a game that adds the
  // level (13th Age), rolls at or under the score (old-school) or rolls a dice pool (Open Legend).
  const dicePool = !!adapter.attributeDicePool;
  const plainChecks = d20Checks && !adapter.levelInitiativeBonus && !adapter.hasTargetNumberSaves;
  /** true: worked out, false: by hand, null: not a part of this game or nothing to say. */
  const parts: Record<RulesetPart, boolean | null> = {
    initiative: hasTurns ? !dicePool : null,
    checks: plainChecks,
    // The sheet has the skills of D&D 5e and no rank for a save, so other systems need a look.
    skills: d20Checks ? fullyChecked : null,
    saves: d20Checks ? fullyChecked : null,
    attacks: d20Checks || !!adapter.resolveAttack,
    // Without a rule of its own, a system gets the critical hits of D&D 5e.
    criticalHits: d20Checks && hasCriticalHitsForAdapter(adapter) && !adapter.criticalDamage && !fullyChecked ? false : null,
    attackBonuses: d20Checks ? !!adapter.weaponProficiencyBonus : null,
    turnActions: hasTurns ? !!adapter.actionEconomy : null,
    spellSlots: d20Checks ? (adapter.characterSheet?.supportsSpellSlotEditor ?? true) : null,
    rests: !!adapter.restModel || !!adapter.restOptions,
    dying: hpModelForAdapter(adapter).deathSaves,
    levelDue: d20Checks ? !!adapter.supportsXpProgression && !OTHER_XP_TABLE.includes(adapter.id) : null,
    difficulty: !!adapter.supportsEncounterDifficulty,
  };
  const names = Object.keys(parts) as RulesetPart[];
  return {
    usesDnd5e: adapter.id === DND5E_ADAPTER_ID && !isRegisteredRuleSystemSlug(ruleSystem ?? ''),
    worksOut: names.filter((part) => parts[part] === true),
    byHand: names.filter((part) => parts[part] === false),
  };
}

/** {@link rulesetSupport} as one short text in the language of `t`. */
export function rulesetSupportText(
  t: TFunction,
  language: string,
  ruleSystem?: string | null,
  customMechanicsProfile?: CustomMechanicsProfile | null,
): string {
  const { usesDnd5e, worksOut, byHand } = rulesetSupport(ruleSystem, customMechanicsProfile);
  const list = (parts: RulesetPart[]) =>
    new Intl.ListFormat(language, { type: 'conjunction' }).format(parts.map((part) => t(`common.rulesetSupport.parts.${part}`)));
  return [
    usesDnd5e ? t('common.rulesetSupport.usesDnd5e') : '',
    worksOut.length > 0 ? t('common.rulesetSupport.worksOut', { parts: list(worksOut) }) : '',
    byHand.length > 0 ? t('common.rulesetSupport.byHand', { parts: list(byHand) }) : '',
  ].filter(Boolean).join(' ');
}

export type RulesetCapabilityStatus = 'available' | 'limited' | 'unavailable';

export interface RulesetCapability {
  key: 'compendium' | 'encounterGeneration' | 'ai' | 'ddb';
  label: string;
  status: RulesetCapabilityStatus;
  summary: string;
}

export interface RulesetCapabilityProfile {
  slug: string;
  name: string;
  isHomebrew: boolean;
  migrationPreview: string[];
  capabilities: RulesetCapability[];
}

const CAPABILITY_STATUS_LABEL: Record<RulesetCapabilityStatus, string> = {
  available: 'Available',
  limited: 'Limited',
  unavailable: 'Unavailable',
};

export function capabilityStatusLabel(status: RulesetCapabilityStatus): string {
  return CAPABILITY_STATUS_LABEL[status];
}

export function homebrewCapabilities(): RulesetCapabilityProfile {
  return {
    slug: '',
    name: 'None / homebrew',
    isHomebrew: true,
    migrationPreview: [
      'Settings can attach an installed rules pack later without deleting sheets, notes, encounters or combatants.',
      'Adding a pack enables its compendium, rules lookups and AI context.',
    ],
    capabilities: [
      {
        key: 'compendium',
        label: 'Compendium and rules lookup',
        status: 'unavailable',
        summary: 'No rules entries, monsters, spells or source text are installed for this campaign.',
      },
      {
        key: 'encounterGeneration',
        label: 'Encounter generation',
        status: 'limited',
        summary: 'No pack monsters or hazards are available to search; use manual combatants or provide your own statblocks.',
      },
      {
        key: 'ai',
        label: 'AI rules context',
        status: 'limited',
        summary: 'AI can use campaign notes and your prompt, but has no installed rules pack to cite or retrieve from.',
      },
      {
        key: 'ddb',
        label: 'D&D Beyond import',
        status: ddbImportSupported('') ? 'available' : 'unavailable',
        summary: 'Hidden until you select an explicit D&D 5e-compatible pack.',
      },
    ],
  };
}

export function rulePackCapabilities(pack: {
  slug: string;
  name: string;
  entryCount: number;
}): RulesetCapabilityProfile {
  const compendiumAvailable = pack.entryCount > 0;
  const ddbAvailable = ddbImportSupported(pack.slug);
  return {
    slug: pack.slug,
    name: pack.name,
    isHomebrew: false,
    migrationPreview: [
      'Settings can switch to another installed pack or back to None / homebrew later.',
      'Switching keeps existing sheets, notes, encounters and combatants, but changes how stored stats are interpreted.',
      'The compendium, the AI rules context, what Campfire works out and D&D Beyond import then follow the newly selected system.',
    ],
    capabilities: [
      {
        key: 'compendium',
        label: 'Compendium and rules lookup',
        status: compendiumAvailable ? 'available' : 'unavailable',
        summary: compendiumAvailable
          ? `${pack.entryCount} installed entries can power search, reader pages and rules lookup.`
          : 'The pack is installed but currently has no entries to search.',
      },
      {
        key: 'encounterGeneration',
        label: 'Encounter generation',
        status: compendiumAvailable ? 'available' : 'limited',
        summary: compendiumAvailable
          ? 'Generator and add-combatant search can draw on matching compendium monsters or hazards when the pack provides them.'
          : 'No pack monsters or hazards are available; use manual combatants or provide your own statblocks.',
      },
      {
        key: 'ai',
        label: 'AI rules context',
        status: compendiumAvailable ? 'available' : 'limited',
        summary: compendiumAvailable
          ? 'AI rules lookup can retrieve and cite this pack alongside campaign notes.'
          : 'AI can use campaign notes and prompts, but this pack has no rules entries to retrieve.',
      },
      {
        key: 'ddb',
        label: 'D&D Beyond import',
        status: ddbAvailable ? 'available' : 'unavailable',
        summary: ddbAvailable
          ? 'D&D Beyond character import is available because this is an explicit 5e-compatible pack.'
          : 'D&D Beyond import stays hidden for this ruleset.',
      },
    ],
  };
}

export function rulesetCapabilitiesForSelection(
  slug: string | null | undefined,
  packs: Array<{ slug: string; name: string; entryCount: number }> | null | undefined,
): RulesetCapabilityProfile {
  if (!slug) return homebrewCapabilities();
  const pack = packs?.find((p) => p.slug === slug);
  if (pack) return rulePackCapabilities(pack);
  return rulePackCapabilities({ slug, name: slug, entryCount: 0 });
}
