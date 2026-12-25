import { BadRequestException } from '@nestjs/common';
import { DICE_ALLOWED_SIDES, DICE_MAX_COUNT, isValidUploadLicense, type RuleEntryType } from '@campfire/schema';

/**
 * Importer for the Open5e v2 API (https://api.open5e.com/v2/). Field shapes
 * below were captured by fetching the LIVE endpoints during development
 * (2026-07-18) — Open5e's v1 API used different names (e.g. a `/monsters/`
 * path, flat `hit_points`/`armor_class` at top level with no nesting) and is
 * NOT what this importer targets. v2 specifics that mattered:
 *   - There is no `/v2/monsters/` route — the monster/statblock list lives at
 *     `/v2/creatures/`. We still expose it to Campfire as ruleEntry.type
 *     'monster' (our vocabulary), just fetched from the creatures path.
 *   - Likewise there is no `/v2/races/` route — that list lives at
 *     `/v2/species/` (verified live 2026-07-19; `/v2/races/` returns the
 *     Open5e SPA's HTML, not JSON). Exposed as ruleEntry.type 'race'.
 *   - Classes (`/v2/classes/`) usually have an EMPTY `desc`; the real prose
 *     lives in `features[]` ({name, desc, gained_at}), which we render into
 *     the markdown body. Subclasses appear in the same list with a non-null
 *     `subclass_of` sub-object. Species text similarly lives in `traits[]`
 *     ({name, desc}) alongside a short top-level `desc`. Feats carry `desc`
 *     plus a `benefits[]` array of {desc} bullets and a flat `prerequisite`
 *     string.
 *   - Every list is paginated: {count, next, previous, results: [...]}. `next`
 *     is a full URL, so pagination just follows it rather than re-deriving
 *     page numbers.
 *   - Nearly every result nests display fields inside sub-objects instead of
 *     flat strings, e.g. spell `school.name`, creature `type.name` /
 *     `size.name`, magicitem `category.name` / `rarity.name`. We use `.name`
 *     with `?? ''` fallbacks throughout in case a field is null for a given
 *     entry (Open5e's data is community-maintained and not 100% uniform).
 *   - `desc` is the long-form text (spells, magicitems); `descriptions[].desc`
 *     is used instead for conditions (an array, since some conditions have
 *     multiple source-specific write-ups — we join them). `/v2/weapons/` and
 *     `/v2/armor/` carry NO `desc` at all (verified live 2026-08-08): they are
 *     pure structured stat rows, so their bodies are rendered from those stats.
 *   - `/v2/magicitems/` contains only MAGIC items — no Longsword, no Chain Mail.
 *     Mundane gear lives at `/v2/weapons/` (75 rows) and `/v2/armor/` (25 rows),
 *     imported as separate sections that both map to ruleEntry.type 'item'
 *     (issue #2096). Weapon `damage_dice` is not reliably a dice expression (the
 *     SRD Net arrives as "0") and `range` is 0/0 for melee but a real 20/60 for a
 *     thrown melee weapon, so neither field is interpreted here.
 *   - A magicitem row EMBEDS the base item it is built on: `weapon` (550 of the
 *     2.3k rows are category "Weapon"; 521 carry the block) and `armor` (131 and
 *     124) hold exactly the stat objects `/v2/weapons/` and `/v2/armor/` publish
 *     at top level — verified live 2026-08-09. A Longsword (+1) is a 1d8 slashing
 *     weapon and the API says so; dropping the block left every magic weapon in
 *     the compendium with no damage at all, which is the whole reason equipping
 *     one granted no attack (issue #2144). The nested block omits `range` /
 *     `long_range`, so a magic weapon's ranged-ness is read from its Ammunition
 *     property alone — which is what the derivation already relies on.
 *   - Licences are NOT in the list rows. A row's `document` sub-object names the book
 *     (key, name, publisher, permalink) but carries no `licenses` (verified live
 *     2026-12-23; it used to, and every entry lost its licence when that stopped, issue
 *     #2230). They live on `/v2/documents/`, one row per book, so an install reads that
 *     list once and looks each entry's book up by key. A book can have SEVERAL licences
 *     (SRD 5.1 is CC-BY-4.0 and OGL 1.0a) and all of them are kept.
 */

export const OPEN5E_DEFAULT_BASE_URL = 'https://api.open5e.com/v2';
/** Importer schema revision. Reinstalling an older pack deterministically refreshes its rows. */
// What matters is only that it DIFFERS from any previously shipped revision. Last bumped for
// #2245: attacks and saves whose structured damage is incomplete now take it from the rules text.
export const OPEN5E_PACK_VERSION = 'open5e-v2-attack-damage-5';
export const MAX_ENTRIES_PER_SECTION = 2000;
// Live sections are large: creatures ~3.5k, magicitems ~2.3k, spells ~2k entries
// (verified against api.open5e.com 2026-07). Open5e's DRF pagination honours large
// `limit` values and returns them in a SINGLE response (verified: `?limit=500` and
// `?limit=1000` both return that many rows in one page), so pulling a section in
// ~500-row pages needs only a handful of round-trips instead of 20-36. The old
// PAGE_LIMIT of 100 forced 20+ serial fetches per large section; with seven sections
// imported concurrently a full install ran for minutes and reliably exceeded client/
// gateway timeouts, so only tiny single-page sections (conditions) ever landed — the
// root cause of issue #53 (shipped pack had only the 21 conditions, no monsters/
// spells/items). 500 keeps each capped section to <=4 pages while staying well under
// any server-side page-size ceiling.
const PAGE_LIMIT = 500;
// Hard upper bound on how many pages we'll follow for one section, independent of the
// entry cap. At PAGE_LIMIT=500 a capped section needs <=4 pages; even an upstream that
// silently ignored `limit` and served 100/page would need ~20. 50 leaves generous head-
// room for legitimate growth while guaranteeing the loop terminates if a misbehaving
// upstream ever returns a `next` cycle or perpetually tiny pages.
const MAX_PAGES_PER_SECTION = 50;
// Real Open5e pages have been observed taking 6-11s to respond (large spell/creature
// pages especially) — 10s was too tight and produced spurious timeouts. 30s gives
// enough headroom while still bounding a truly hung request.
const FETCH_TIMEOUT_MS = 30_000;
// Retries are for transient failures only (timeout or 5xx) — a 4xx or malformed-JSON
// response is a real problem with the request/upstream shape and retrying won't help.
const PAGE_RETRY_BACKOFFS_MS = [1_000, 3_000];

export type Open5eSection = 'spells' | 'monsters' | 'items' | 'conditions' | 'classes' | 'races' | 'feats' | 'weapons' | 'armor';

/**
 * Campfire section → Open5e v2 URL path. EXPORTED (issue #568) so the nightly live-source
 * smoke (test/rules-live-smoke.e2e-spec.ts) probes the paths this importer ACTUALLY requests
 * rather than a hand-copied list in the test. The `/v2/monsters/` → `/v2/creatures/` and
 * `/v2/races/` → `/v2/species/` moves recorded in the file header are precisely the kind of
 * drift a duplicated list would stop noticing the moment the two copies diverge.
 */
export const OPEN5E_SECTION_TO_PATH: Record<Open5eSection, string> = {
  spells: 'spells',
  monsters: 'creatures', // v2 has no /monsters/ route — see file header note.
  items: 'magicitems',
  conditions: 'conditions',
  classes: 'classes',
  races: 'species', // v2 has no /races/ route either — see file header note.
  feats: 'feats',
  weapons: 'weapons',
  armor: 'armor',
};

const SECTION_TO_ENTRY_TYPE: Record<Open5eSection, RuleEntryType> = {
  spells: 'spell',
  monsters: 'monster',
  items: 'item',
  conditions: 'condition',
  classes: 'class',
  races: 'race',
  feats: 'feat',
  // Weapons and armour are Campfire `item` entries like magic items — the distinction
  // upstream is which endpoint they came from, not what kind of thing they are.
  weapons: 'item',
  armor: 'item',
};

export interface ImportedEntry {
  slug: string;
  name: string;
  type: RuleEntryType;
  summary: string;
  body: string;
  dataJson: string | null;
  license: string;
  /** Human-readable source/document label (Open5e `document.name`), e.g. "System Reference Document 5.1". */
  source: string;
  /**
   * Per-entry provenance (issue #734). Optional because most importers only know the
   * license + document label; the service layer fills these from pack metadata when the
   * importer leaves them unset ('' → inherit the pack's value). OSR populates
   * `attribution` from its OsrSource.attribution credit line.
   */
  attribution?: string;
  /** Creator/rights-holder to credit, when separable from `attribution`. */
  author?: string;
  /** Deep link back to the entry on its origin site. */
  sourceUrl?: string;
  /** Optional bundled game-icons.net slug to seed the entry's icon override (issue #305). Open5e imports leave this unset — the web app derives a default from type/dataJson. */
  iconSlug?: string;
}

/** Minimal structured logger so a summary can be asserted on in tests without console spying. */
export interface Open5eImportLogger {
  warn(message: string): void;
  /** Informational, non-problem events (e.g. the per-section import-count summary). */
  info(message: string): void;
}

const consoleLogger: Open5eImportLogger = {
  // eslint-disable-next-line no-console
  warn: (message: string) => console.warn(message),
  // eslint-disable-next-line no-console
  info: (message: string) => console.info(message),
};

export interface Open5eSectionResult {
  entries: ImportedEntry[];
  /** Rows present in a fetched page but skipped (malformed row, or a cross-origin `next` link refused). */
  skippedCount: number;
  /** Same-name rows collapsed to one canonical entry per (name,type) across documents (issue #143). */
  dedupedCount: number;
  /**
   * True when pagination stopped EARLY at the per-section page cap rather than reaching the
   * end of the source. Deliberately separate from `skippedCount`: no row was dropped here, so
   * folding it into the skip count would tell an operator rows were discarded when none were.
   * rules.service's manifestIsComplete() consults both — a truncated fetch is not a provable
   * full manifest and must not authorise deleting installed rows.
   */
  truncated: boolean;
}

interface Open5ePage {
  count: number;
  next: string | null;
  previous: string | null;
  results: Array<Record<string, unknown>>;
}

function asString(v: unknown): string {
  if (typeof v !== 'string') return '';
  // Some Open5e entries carry LITERAL escape sequences (a backslash followed by
  // "n"/"t") in their text instead of real whitespace, which breaks markdown
  // tables and paragraph breaks in the reader. Normalise to real characters.
  return v.replace(/\\r\\n|\\n/g, '\n').replace(/\\t/g, '\t');
}

function nestedName(v: unknown): string {
  if (v && typeof v === 'object' && 'name' in v) return asString((v as Record<string, unknown>).name);
  return '';
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/**
 * License text for an entry whose book Open5e does not list, or lists without a licence.
 * It must be a visible value rather than '': a blank license means "inherit the pack's",
 * which would claim an open licence nobody stated.
 */
export const OPEN5E_UNKNOWN_LICENSE = 'License unknown';

/** Joins the names of a book's licences into the single `license` string an entry stores. */
const LICENSE_SEPARATOR = ' / ';

/** The licence and credit every entry from one Open5e document (book) carries. */
export type Open5eProvenance = Required<Pick<ImportedEntry, 'license' | 'attribution' | 'author' | 'sourceUrl'>>;

/** Every Open5e document by lower-cased key, e.g. "srd-2014". */
export type Open5eDocuments = ReadonlyMap<string, Open5eProvenance>;

/** What a section mapper produces: everything except what only the document list knows. */
type MappedRow = Omit<ImportedEntry, keyof Open5eProvenance>;

function documentProvenance(doc: Record<string, unknown>): Open5eProvenance {
  const licenses = Array.isArray(doc.licenses) ? doc.licenses.map((l) => nestedName(l).trim()).filter(Boolean) : [];
  // Checked one by one: joined to an open licence, a restricted one would pass as open. Stored
  // alone it makes the install refuse the entry.
  const restricted = licenses.find((name) => !isValidUploadLicense(name));
  const publisher = nestedName(doc.publisher).trim();
  // Upstream records "Not sure." for a book whose authors it does not know.
  const listed = asString(doc.author).trim().replace(/\.$/, '');
  const authors = /^not sure$/i.test(listed) ? '' : listed;
  const permalink = asString(doc.permalink).trim();
  return {
    // 160 is what an acquired item's saved copy can hold; the longest live value is 65.
    license: truncate(restricted ?? [...new Set(licenses)].join(LICENSE_SEPARATOR), 160) || OPEN5E_UNKNOWN_LICENSE,
    // `author` is capped at 200 characters by the schema and SRD 5.1's author list is longer,
    // so the short publisher name goes there and the full list goes in the credit line.
    author: truncate(publisher || authors, 200),
    attribution: authors || publisher ? truncate(`Credit: ${authors || publisher}`, 500) : '',
    sourceUrl: /^https?:\/\//i.test(permalink) && permalink.length <= 500 ? permalink : '',
  };
}

const UNKNOWN_DOCUMENT: Open5eProvenance = documentProvenance({});

/**
 * The document a row SAYS it came from, or '' when it names none. Unlike {@link documentKeyOf}
 * this never guesses from the slug prefix: a guess is good enough to rank duplicates, but not
 * to state a licence.
 */
function statedDocumentKey(row: Record<string, unknown>): string {
  const doc = asRecord(row.document);
  return asString(doc ? doc.key : row.document).toLowerCase();
}

/**
 * The Open5e document slug an entry came from. `row.document` is usually a sub-object
 * ({key, name, licenses}), but some rows carry `document` as a bare slug string, so we
 * handle both. Falls back to the slug prefix before the first '_' (Open5e keys are shaped
 * `<document-slug>_<name-slug>`, e.g. "srd_fireball" / "a5e-ag_fireball"), which is how the
 * same-named triplicates are told apart (issue #143).
 */
function documentKeyOf(row: Record<string, unknown>): string {
  const doc = row.document;
  if (doc && typeof doc === 'object') {
    const key = asString((doc as Record<string, unknown>).key);
    if (key) return key.toLowerCase();
  } else if (typeof doc === 'string' && doc) {
    return doc.toLowerCase();
  }
  const key = asString(row.key);
  const underscore = key.indexOf('_');
  return underscore > 0 ? key.slice(0, underscore).toLowerCase() : '';
}

/** Human-readable source/document label for an entry — `document.name`, else the slug. */
function sourceOf(row: Record<string, unknown>): string {
  const doc = row.document;
  if (doc && typeof doc === 'object') {
    const name = asString((doc as Record<string, unknown>).name);
    if (name) return name;
    const key = asString((doc as Record<string, unknown>).key);
    if (key) return key;
  } else if (typeof doc === 'string' && doc) {
    return doc;
  }
  return '';
}

/**
 * Canonicality rank for de-duplicating same-name entries across Open5e documents
 * (issue #143): a fresh install returns e.g. `srd_fireball`, `srd-2024_fireball`, and
 * `a5e-ag_fireball` — three identical-looking "Fireball" rows. We keep exactly one,
 * preferring the most-canonical source:
 *   0 — SRD 5.1 (`srd`), the OGL 5e baseline everyone shares
 *   1 — any other official SRD document (`srd-2024` = SRD 5.2 / CC-BY, etc.)
 *   2 — everything else (Advanced 5e `a5e-*`, third-party books)
 * Lower wins; ties keep the first-seen row (stable).
 */
function documentRank(row: Record<string, unknown>): number {
  const key = documentKeyOf(row);
  if (key === 'srd') return 0;
  if (key.startsWith('srd')) return 1;
  return 2;
}

function mapSpell(row: Record<string, unknown>): MappedRow {
  const school = nestedName(row.school);
  const level = typeof row.level === 'number' ? row.level : null;
  const desc = asString(row.desc);
  return {
    slug: asString(row.key) || asString(row.name),
    name: asString(row.name),
    type: 'spell',
    summary: truncate([school, level !== null ? `level ${level}` : null].filter(Boolean).join(' · ') || desc, 300),
    body: desc,
    dataJson: JSON.stringify({ school, level, castingTime: row.casting_time ?? null, range: row.range_text ?? null, duration: row.duration ?? null, concentration: row.concentration ?? null, ritual: row.ritual ?? null }),
    source: sourceOf(row),
  };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function nameOrString(v: unknown): string {
  return nestedName(v) || asString(v);
}

function numberOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function diceExpression(count: unknown, die: unknown, bonus: unknown): string | null {
  const n = numberOrNull(count);
  const rawDie = asString(die).toLowerCase();
  if (n === null || !/^d\d+$/.test(rawDie)) return null;
  const base = `${n}${rawDie}`;
  const b = numberOrNull(bonus);
  if (b === null || b === 0) return base;
  return `${base} ${b > 0 ? '+' : '-'} ${Math.abs(b)}`;
}

function directDamageExpression(action: Record<string, unknown>): string | null {
  const dice = asString(action.damage_dice);
  if (!dice) return null;
  const bonus = numberOrNull(action.damage_bonus);
  if (bonus === null || bonus === 0 || /[+-]\s*\d+/.test(dice)) return dice;
  return `${dice} ${bonus > 0 ? '+' : '-'} ${Math.abs(bonus)}`;
}

interface NormalizedDamage {
  expression: string;
  type: string | null;
}

function normalizedAttack(raw: unknown): Record<string, unknown> | null {
  const attack = asRecord(raw);
  if (!attack) return null;

  const damage: NormalizedDamage[] = [];
  const primary = diceExpression(attack.damage_die_count, attack.damage_die_type, attack.damage_bonus);
  if (primary) damage.push({ expression: primary, type: nameOrString(attack.damage_type) || null });
  const extra = diceExpression(attack.extra_damage_die_count, attack.extra_damage_die_type, attack.extra_damage_bonus);
  if (extra) damage.push({ expression: extra, type: nameOrString(attack.extra_damage_type) || null });

  return {
    ...attack,
    attackBonus: numberOrNull(attack.to_hit_mod ?? attack.attack_bonus),
    damage,
  };
}

const ABILITY = '(Strength|Dexterity|Constitution|Intelligence|Wisdom|Charisma|STR|DEX|CON|INT|WIS|CHA)';
const DAMAGE =
  '\\d+(?: \\(\\d+d\\d+(?: ?[+-] ?\\d+)?\\))? (?:acid|bludgeoning|cold|fire|force|lightning|necrotic|piercing|poison|psychic|radiant|slashing|thunder) damage\\b';
const CONDITION = '(?:if|when|while|against|on|in|at range|with shillelagh)\\b(?:(?! plus )[^,.])*';
/** "Melee Weapon Attack: +4 to hit, ... Hit: " (SRD 5.1) or "Melee Attack Roll: +7, reach 5 ft. " (SRD 5.2). */
const ATTACK_OPENING = new RegExp(
  `^(?:\\([^)]*\\) )?(?:Melee or Ranged|Melee|Ranged) (?:(?:Weapon|Spell) Attack: ?[+-]?\\d[^:]* Hit:|Attack Roll: ?[+-]?\\d[^:]*? (?:ft\\.|feet)(?: Hit:)?) (?=${DAMAGE})`,
  'i',
);
const NEXT_DAMAGE = new RegExp(`^(?:,? (?:plus|and) )?(${DAMAGE})`, 'i');
/** ", or 8 (1d10 + 3) slashing damage if used with two hands": the attack's other option, never added to the first. */
const OTHER_OPTION = new RegExp(`^(?: in melee)?,? or (?:half damage|${DAMAGE}(?: plus ${DAMAGE})*) ${CONDITION}`, 'i');
/** SRD 5.1: "DC 18 Dexterity saving throw[ against this magic], taking 54 (12d8) acid damage on a failed save, or half as much damage on a successful one". */
const SAVE_FOR_HALF = new RegExp(
  `\\bDC (\\d+) ${ABILITY} sav(?:e|ing throw)(?: against (?:this )?\\w+)?,? taking (${DAMAGE}(?: (?:plus|and) ${DAMAGE})*) on a fail(?:ed save|ed saving throw|ure),? (?:or|and) (?:taking )?half(?: as much| the)?(?: damage)? on a success`,
  'i',
);
/** SRD 5.2: "Dexterity Saving Throw: DC 18, each creature in ... Failure: 54 (12d8) Acid damage. Success: Half damage." */
const FAILURE_AND_HALF = new RegExp(
  `^(?:[^:]*\\. )?${ABILITY} Saving Throw: DC (\\d+), [^:]*\\. Failure: (${DAMAGE}(?: (?:plus|and) ${DAMAGE})*)(?:\\.|,? and\\b(?! \\d))[^:]* Success: Half damage\\b`,
  'i',
);
/** A save that repeats, or one of several effects to choose from, is not what one click should roll. */
const REPEATED_OR_CHOSEN = /\b(?:starts?|ends?|start of|end of|enters)\b[^.]*\b(?:turn|turns|time)\b|\b(?:each|every) (?:time|round)\b|\bof the following\b|\bchooses?\b|\brandom/i;

const plainRulesText = (desc: string): string =>
  desc.replace(/[_*]/g, '').replace(/[\u2212\u2013]/g, '-').replace(/\s+/g, ' ').trim();

/**
 * "7 (1d6 + 4) Piercing damage" or "1 Piercing damage"; null when the printed average does not fit
 * the dice. The dice roller takes at most 20 dice in one term, so 26d6 becomes "20d6 + 6d6".
 */
function damagePart(text: string): NormalizedDamage | null {
  const m = text.match(/^(\d+)(?: \((\d+)d(\d+)(?: ?([+-]) ?(\d+))?\))? (\w+)/);
  if (!m) return null;
  const [, average, count, sides, sign, bonus, type] = m;
  const flat = bonus ? Number(sign + bonus) : 0;
  const dice: string[] = [];
  if (count) {
    if (!DICE_ALLOWED_SIDES.has(Number(sides))) return null;
    if (Number(average) !== Math.max(1, Math.floor((Number(count) * (Number(sides) + 1)) / 2 + flat))) return null;
    for (let left = Number(count); left > 0; left -= DICE_MAX_COUNT) dice.push(`${Math.min(left, DICE_MAX_COUNT)}d${sides}`);
  }
  return {
    expression: count ? `${dice.join(' + ')}${flat ? ` ${sign} ${bonus}` : ''}` : average,
    type: type[0].toUpperCase() + type.slice(1).toLowerCase(),
  };
}

/**
 * The damage an attack always deals on a hit, read from the standard statblock wording, e.g.
 * "Hit: 7 (1d6 + 4) Piercing damage plus 17 (5d6) Poison damage". Conditional damage is left out.
 * Null when the wording is unfamiliar at any point.
 */
function damageFromAttackText(desc: string): NormalizedDamage[] | null {
  const text = plainRulesText(desc);
  const opening = text.match(ATTACK_OPENING);
  if (!opening) return null;
  let rest = text.slice(opening[0].length);
  const damage: NormalizedDamage[] = [];
  for (let m = rest.match(NEXT_DAMAGE); m; m = rest.match(NEXT_DAMAGE)) {
    const part = damagePart(m[1]);
    if (!part) return null;
    const after = rest.slice(m[0].length);
    // "plus 2 (1d4) Slashing damage if the attack roll had Advantage" is not automatic.
    const condition = after.match(new RegExp(`^ (?!in melee)${CONDITION}`, 'i'));
    if (condition && damage.length === 0) return null;
    if (!condition) damage.push(part);
    rest = after.slice(condition?.[0].length ?? 0).replace(OTHER_OPTION, '');
  }
  // The sentence must end here, or go on to something other than more damage.
  return /^(?:$|\.|,? and\b(?! \d))/i.test(rest) ? damage : null;
}

/** A save whose text states its full damage and that a success halves it, which is how such an action resolves. */
function saveForHalfFromText(desc: string): { savingThrow: { dc: number; ability: string }; damage: NormalizedDamage[] } | null {
  const text = plainRulesText(desc);
  const older = text.match(SAVE_FOR_HALF);
  const m = older ?? text.match(FAILURE_AND_HALF);
  if (!m) return null;
  const before = text.slice(0, text.indexOf(m[3]));
  // One save and nothing else: no attack, earlier save, earlier damage, or second save for damage.
  if (REPEATED_OR_CHOSEN.test(before) || /\bAttack(?: Roll)?:|\d+d\d+/i.test(before)) return null;
  if ((before.match(/\bDC \d/g) ?? []).length !== 1 || SAVE_FOR_HALF.test(text.slice(m.index! + m[0].length))) return null;
  const damage = (m[3].match(new RegExp(DAMAGE, 'gi')) ?? []).map(damagePart);
  if (!damage.every((part) => part !== null)) return null;
  return { savingThrow: { dc: Number(older ? m[1] : m[2]), ability: older ? m[2] : m[1] }, damage };
}

/** Drops a damage type the source names without its dice, once the text has settled the whole roll. */
function withoutLooseDamageTypes(attack: Record<string, unknown>): Record<string, unknown> {
  const loose = ['', 'extra_'].filter(
    (part) => attack[`${part}damage_type`] && !(attack[`${part}damage_die_count`] && attack[`${part}damage_die_type`]),
  );
  return { ...attack, ...Object.fromEntries(loose.map((part) => [`${part}damage_type`, null])) };
}

const damageKey = (damage: NormalizedDamage[]): string =>
  damage.map((d) => `${d.expression} ${d.type ?? ''}`.toLowerCase()).sort().join('|');

function savingThrowFrom(action: Record<string, unknown>, desc: string): { dc: number; ability: string | null } | null {
  const directDc = numberOrNull(action.save_dc ?? action.dc);
  const directAbility = nameOrString(action.save_ability ?? action.saving_throw_ability);
  if (directDc !== null) return { dc: directDc, ability: directAbility || null };

  // Open5e v2 currently leaves saves embedded in `desc`, rather than exposing a
  // structured save field. Capture the first DC/ability pair for at-a-glance UI while
  // retaining the complete description below as the rules-text source of truth.
  const match = desc.match(/\bDC\s+(\d+)\s+(Strength|Dexterity|Constitution|Intelligence|Wisdom|Charisma|STR|DEX|CON|INT|WIS|CHA)\b/i);
  if (!match) return null;
  return { dc: Number(match[1]), ability: match[2] };
}

function usageFrom(action: Record<string, unknown>): Record<string, unknown> | null {
  const raw = asRecord(action.usage_limits ?? action.usage);
  const type = asString(raw?.type).toUpperCase();
  const param = numberOrNull(raw?.param ?? raw?.uses);
  // SRD 5.2 rows such as the Medusa's gaze say plain `RECHARGE` for the same thing (issue #2229).
  if ((type === 'RECHARGE_ON_ROLL' || type === 'RECHARGE') && param !== null) {
    return { ...raw, type: 'recharge', min: param, max: 6, label: `Recharge ${param}\u20136` };
  }
  if (type === 'PER_DAY' && param !== null) {
    return { ...raw, type: 'perDay', uses: param, label: `${param}/Day` };
  }
  if (raw) {
    const label = asString(raw.label);
    return { ...raw, ...(label ? { label } : {}) };
  }

  const recharge = `${asString(action.name)} ${asString(action.desc)}`.match(/\bRecharge\s+(\d+)(?:\s*[-\u2013]\s*(\d+))?/i);
  if (!recharge) return null;
  const min = Number(recharge[1]);
  const max = recharge[2] ? Number(recharge[2]) : 6;
  return { type: 'recharge', min, max, label: `Recharge ${min}\u2013${max}` };
}

/**
 * Keep every Open5e action object's source fields, then add a small canonical layer for
 * shared Campfire consumers. In particular, `desc` is copied verbatim (apart from the
 * importer's existing literal-newline cleanup), so imperfect upstream structured fields
 * can never erase or rewrite rules text.
 */
function normalizeCreatureAction(raw: unknown): Record<string, unknown> | null {
  const action = asRecord(raw);
  if (!action) return null;
  const name = asString(action.name);
  const desc = asString(action.desc ?? action.description);
  const attacks = Array.isArray(action.attacks) ? action.attacks.map(normalizedAttack).filter((v): v is Record<string, unknown> => v !== null) : [];
  const attackBonus = numberOrNull(action.attack_bonus) ?? attacks.map((a) => numberOrNull(a.attackBonus)).find((v) => v !== null) ?? null;
  const directDamage = directDamageExpression(action);
  const structuredDamage = directDamage
    ? [{ expression: directDamage, type: nameOrString(action.damage_type) || null }]
    : attacks.flatMap((attack) => (Array.isArray(attack.damage) ? (attack.damage as NormalizedDamage[]) : []));
  // Issue #2245: the structured data often lacks extra dice or the flat bonus, lists both options
  // of a "melee or ranged" attack, and never has a save's damage. The text decides, but only
  // where it is unambiguous.
  const attackDamage = attackBonus === null ? null : damageFromAttackText(desc);
  const save = attackBonus === null && structuredDamage.length === 0 ? saveForHalfFromText(desc) : null;
  const textDamage = attackDamage ?? save?.damage;
  const damage = textDamage && damageKey(textDamage) !== damageKey(structuredDamage) ? textDamage : structuredDamage;

  return {
    ...action,
    name,
    desc,
    actionType: asString(action.action_type) || null,
    attackBonus,
    damage,
    savingThrow: save?.savingThrow ?? savingThrowFrom(action, desc),
    usage: usageFrom(action),
    legendaryActionCost: numberOrNull(action.legendary_action_cost),
    attacks: attackDamage ? attacks.map(withoutLooseDamageTypes) : attacks,
  };
}

function normalizedCreatureActions(v: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(v)) return [];
  return v
    .map(normalizeCreatureAction)
    .filter((action): action is Record<string, unknown> => action !== null && Boolean(action.name || action.desc))
    .sort((a, b) => (numberOrNull(a.order_in_statblock) ?? Number.MAX_SAFE_INTEGER) - (numberOrNull(b.order_in_statblock) ?? Number.MAX_SAFE_INTEGER));
}

export function mapCreature(row: Record<string, unknown>): MappedRow {
  const type = nestedName(row.type);
  const size = nestedName(row.size);
  const cr = row.challenge_rating;
  // Open5e v2 puts every active ability in one `actions[]` array and distinguishes
  // regular/reaction/legendary entries with `action_type`; passive abilities live in
  // `traits[]`. Older Open5e-compatible mirrors expose the four arrays separately.
  // Support both shapes at the adapter boundary and store one stable camelCase shape.
  const combinedActions = normalizedCreatureActions(row.actions);
  const regularActions = combinedActions.filter((action) => !['LEGENDARY_ACTION', 'REACTION'].includes(asString(action.actionType).toUpperCase()));
  const legendaryActions = [
    ...combinedActions.filter((action) => asString(action.actionType).toUpperCase() === 'LEGENDARY_ACTION'),
    ...normalizedCreatureActions(row.legendary_actions),
  ];
  const lairActions = normalizedCreatureActions(row.lair_actions);
  const reactions = [
    ...combinedActions.filter((action) => asString(action.actionType).toUpperCase() === 'REACTION'),
    ...normalizedCreatureActions(row.reactions),
  ];
  const specialAbilities = [
    ...normalizedCreatureActions(row.special_abilities),
    ...normalizedCreatureActions(row.traits),
  ];
  const defenses = row.resistances_and_immunities &&
    typeof row.resistances_and_immunities === 'object' &&
    !Array.isArray(row.resistances_and_immunities)
    ? row.resistances_and_immunities as Record<string, unknown>
    : null;
  return {
    slug: asString(row.key) || asString(row.name),
    name: asString(row.name),
    type: 'monster',
    summary: truncate([size, type, cr !== undefined && cr !== null ? `CR ${cr}` : null].filter(Boolean).join(' · '), 300),
    body: '', // creatures don't have a single desc field in v2 — statblock lives in dataJson
    dataJson: JSON.stringify({
      type,
      size,
      challengeRating: cr ?? null,
      armorClass: row.armor_class ?? null,
      hitPoints: row.hit_points ?? null,
      speed: row.speed ?? null,
      // Preserve the complete v2 object so qualifiers/exceptions are not erased. The
      // top-level aliases feed older presentation paths and retain the structured
      // damage-type objects rather than coercing them to "[object Object]".
      resistances_and_immunities: defenses,
      damage_resistances: defenses?.damage_resistances ?? row.damage_resistances ?? null,
      damage_vulnerabilities: defenses?.damage_vulnerabilities ?? row.damage_vulnerabilities ?? null,
      damage_immunities: defenses?.damage_immunities ?? row.damage_immunities ?? null,
      abilityScores: row.ability_scores ?? null,
      // Preserve published final modifiers verbatim. The creature-roll catalog only offers
      // these explicitly supplied saves/skills; inferring proficiency here would fabricate
      // mechanics. Keep both current Open5e v2 fields and older compatible aliases.
      saves: row.saves ?? row.saving_throws ?? row.savingThrows ?? null,
      strength_save: row.strength_save ?? null,
      dexterity_save: row.dexterity_save ?? null,
      constitution_save: row.constitution_save ?? null,
      intelligence_save: row.intelligence_save ?? null,
      wisdom_save: row.wisdom_save ?? null,
      charisma_save: row.charisma_save ?? null,
      skills: row.skills ?? row.skill_mods ?? row.skillMods ?? null,
      specialAbilities,
      actions: regularActions,
      legendaryActions,
      lairActions,
      reactions,
    }),
    source: sourceOf(row),
  };
}

/**
 * Magic items from `/v2/magicitems/`, including the base weapon or armour they are built on
 * (issue #2144).
 *
 * A magic weapon row nests the complete `/v2/weapons/` stat object under `weapon` (and a
 * magic armour row nests `/v2/armor/`'s under `armor`), naming the base item it modifies:
 * Longsword (+1) embeds the Longsword's 1d8 slashing, Greatsword of Sharpness embeds 2d6.
 * Keeping only `{category, rarity, requiresAttunement}` threw all of it away, so every magic
 * weapon in the compendium arrived with no damage — and equipping one derived no attack, the
 * symptom #2097 was supposed to have fixed. These are exactly the weapons a DM hands out, so
 * in practice it was most of them.
 *
 * `category` ("Weapon") stays as upstream's magic-item shelf and is NOT conflated with the
 * `itemKind` discriminator the nested block contributes; a row with no nested block keeps
 * `category` alone, which is still enough for a consumer to know it is a weapon it cannot
 * price out (the SRD's generic "+1 Weapon" is one).
 */
export function mapMagicItem(row: Record<string, unknown>): MappedRow {
  const category = nestedName(row.category);
  const rarity = nestedName(row.rarity);
  const desc = asString(row.desc);
  const weapon = asRecord(row.weapon);
  const armor = weapon ? null : asRecord(row.armor);
  const base = weapon ? weaponFacts(weapon) : armor ? armorFacts(armor) : null;
  const baseName = nestedName(weapon ?? armor ?? null);
  const statLines = base
    ? (base.itemKind === 'weapon' ? weaponBodyLines(base) : armorBodyLines(base)).concat(
        baseName ? `**Base item:** ${baseName}` : [],
      )
    : [];
  return {
    slug: asString(row.key) || asString(row.name),
    name: asString(row.name),
    type: 'item',
    summary: truncate(
      [category, rarity, base?.itemKind === 'weapon' ? weaponDamageLine(base) : (base?.acDisplay ?? '')]
        .filter(Boolean)
        .join(' · ') || desc,
      300,
    ),
    // Stats first, then upstream's prose: the prose describes what the magic does, and reads
    // as an answer to the stat block rather than a replacement for it.
    body: [...statLines, desc].filter(Boolean).join('\n\n'),
    // `baseItem` is the NAME of the weapon/armour this magic item is built on ("Longsword" for
    // a Longsword (+1)). Kept because a character trained in that weapon by name is trained in
    // the magic version of it, and the item's own name never says so (issue #2144 review).
    dataJson: JSON.stringify({
      category,
      rarity,
      requiresAttunement: row.requires_attunement ?? null,
      ...base,
      ...(baseName ? { baseItem: baseName } : {}),
    }),
    source: sourceOf(row),
  };
}

/**
 * One entry from a weapon's `properties[]` (issue #2096). Upstream nests the property
 * itself and keeps the per-weapon particulars beside it:
 *
 *   { "property": { "name": "Versatile", "type": null, "desc": "…" }, "detail": "1d10" }
 *
 * `detail` is where the facts that vary per weapon live — Versatile's two-handed die
 * ("1d10"), Thrown's range ("Range 20/60") — so dropping it would lose exactly the part a
 * consumer needs. `type` is `"Mastery"` for a 2024 weapon mastery (Sap, Vex, Nick, Topple,
 * …), which is a different axis from a physical property like Finesse or Two-Handed and
 * must stay distinguishable; the `desc` is left behind because it is boilerplate rules text
 * repeated verbatim on every weapon that has the property, and the entry body already
 * carries prose.
 */
function weaponProperties(v: unknown): Array<{ name: string; type: string | null; detail: string | null }> {
  if (!Array.isArray(v)) return [];
  const out: Array<{ name: string; type: string | null; detail: string | null }> = [];
  for (const raw of v as Array<Record<string, unknown>>) {
    const prop = raw?.property;
    const name = nestedName(prop) || asString(raw?.name);
    if (!name) continue;
    const type = prop && typeof prop === 'object' ? asString((prop as Record<string, unknown>).type) : '';
    const detail = asString(raw?.detail);
    out.push({ name, type: type || null, detail: detail || null });
  }
  return out;
}

/**
 * Mundane weapons from `/v2/weapons/` (issue #2096) — the SRD's Longsword, Longbow, Dagger,
 * and so on, which `/v2/magicitems/` has never contained.
 *
 * Faithful ingestion, no interpretation: `damage_dice` is stored exactly as upstream sent it
 * and is NOT validated as a dice expression here, because it is not always one (the SRD Net
 * arrives as the string `"0"`). Whoever builds an attack out of this data is the layer that
 * has to decide what an unusable value means; silently dropping or "fixing" it here would
 * hide a real upstream shape from every consumer at once. Same reasoning for `range` —
 * melee weapons report `0/0`, while a thrown melee weapon like the Dagger reports a real
 * `20/60`, so range alone does not classify a weapon as ranged and this mapper does not
 * pretend otherwise.
 */
export function mapWeapon(row: Record<string, unknown>): MappedRow {
  const facts = weaponFacts(row);
  return {
    slug: asString(row.key) || asString(row.name),
    name: asString(row.name),
    type: 'item',
    summary: truncate(weaponSummaryBits(facts).join(' · '), 300),
    // These rows carry NO `desc` (verified live 2026-08-08) — unlike spells and magic items,
    // an Open5e weapon is pure structured data. Rendering the stats as the body keeps the
    // compendium reader from showing a blank page, the same way mapClass/mapSpecies render
    // their `features`/`traits` arrays into markdown instead of leaving an empty `desc`.
    body: weaponBodyLines(facts).join('\n\n'),
    dataJson: JSON.stringify(facts),
    source: sourceOf(row),
  };
}

/** Mundane armour and shields from `/v2/armor/` (issue #2096). Same no-`desc` shape as weapons. */
export function mapArmor(row: Record<string, unknown>): MappedRow {
  const facts = armorFacts(row);
  return {
    slug: asString(row.key) || asString(row.name),
    name: asString(row.name),
    type: 'item',
    summary: truncate([facts.armorCategory ?? '', facts.acDisplay ? `AC ${facts.acDisplay}` : ''].filter(Boolean).join(' · '), 300),
    body: armorBodyLines(facts).join('\n\n'),
    dataJson: JSON.stringify(facts),
    source: sourceOf(row),
  };
}

/**
 * The weapon stats one Open5e row publishes, in the single shape every consumer reads
 * (issues #2096, #2144).
 *
 * Shared verbatim by `/v2/weapons/` rows, where these fields sit at top level, and by the
 * `weapon` block a `/v2/magicitems/` row embeds for the base weapon it is built on. One
 * function so a magic Longsword (+1) and a mundane Longsword reach the equipped-action
 * derivation as the same thing — the alternative was a second, drifting copy of the shape
 * the derivation happens to consume.
 *
 * Faithful ingestion, no interpretation: `damage_dice` is stored exactly as upstream sent it
 * and is NOT validated as a dice expression here, because it is not always one (the SRD Net
 * arrives as the string `"0"`). Whoever builds an attack out of this data is the layer that
 * has to decide what an unusable value means; silently dropping or "fixing" it here would
 * hide a real upstream shape from every consumer at once. Same reasoning for `range` —
 * melee weapons report `0/0`, while a thrown melee weapon like the Dagger reports a real
 * `20/60`, so range alone does not classify a weapon as ranged and this mapper does not
 * pretend otherwise. A nested block carries no range at all, so both come back null there.
 */
interface WeaponFacts {
  itemKind: 'weapon';
  damageDice: string | null;
  damageType: string | null;
  range: number | null;
  longRange: number | null;
  distanceUnit: string | null;
  isSimple: boolean | null;
  isImprovised: boolean | null;
  properties: Array<{ name: string; type: string | null; detail: string | null }>;
}

function weaponFacts(w: Record<string, unknown>): WeaponFacts {
  return {
    // Discriminator for a consumer reading a mixed bag of `item` entries. Deliberately
    // NOT called `category`: mapMagicItem already uses that key for the upstream magic-item
    // category ("Wondrous Item", "Weapon", …), and overloading it would make
    // `data.category === 'weapon'` mean two different things depending on which endpoint
    // the row came from.
    itemKind: 'weapon',
    damageDice: asString(w.damage_dice) || null,
    damageType: nestedName(w.damage_type) || null,
    range: numberOrNull(w.range),
    longRange: numberOrNull(w.long_range),
    distanceUnit: asString(w.distance_unit) || null,
    isSimple: typeof w.is_simple === 'boolean' ? w.is_simple : null,
    isImprovised: typeof w.is_improvised === 'boolean' ? w.is_improvised : null,
    properties: weaponProperties(w.properties),
  };
}

/** "1d8 slashing", or '' when upstream gave neither half. */
function weaponDamageLine(facts: WeaponFacts): string {
  return [facts.damageDice ?? '', (facts.damageType ?? '').toLowerCase()].filter(Boolean).join(' ');
}

function weaponSummaryBits(facts: WeaponFacts): string[] {
  return [
    facts.isSimple === null ? '' : facts.isSimple ? 'simple weapon' : 'martial weapon',
    weaponDamageLine(facts),
    facts.properties.filter((p) => p.type !== 'Mastery').map((p) => p.name).join(', '),
  ].filter(Boolean);
}

function weaponBodyLines(facts: WeaponFacts): string[] {
  const damageLine = weaponDamageLine(facts);
  const physical = facts.properties.filter((p) => p.type !== 'Mastery');
  const masteries = facts.properties.filter((p) => p.type === 'Mastery');
  return [
    damageLine ? `**Damage:** ${damageLine}` : '',
    facts.range !== null && facts.range > 0
      ? `**Range:** ${facts.range}/${facts.longRange ?? facts.range} ${facts.distanceUnit || 'feet'}`
      : '',
    physical.length ? `**Properties:** ${physical.map((p) => (p.detail ? `${p.name} (${p.detail})` : p.name)).join(', ')}` : '',
    masteries.length ? `**Mastery:** ${masteries.map((p) => p.name).join(', ')}` : '',
  ].filter(Boolean);
}

interface ArmorFacts {
  itemKind: 'armor';
  armorCategory: string | null;
  acDisplay: string | null;
  acBase: number | null;
  acAddDex: boolean | null;
  acCapDex: number | null;
  grantsStealthDisadvantage: boolean | null;
  strengthScoreRequired: number | null;
}

/** The armour counterpart of {@link weaponFacts}, shared by `/v2/armor/` and a nested block. */
function armorFacts(a: Record<string, unknown>): ArmorFacts {
  return {
    itemKind: 'armor',
    armorCategory: asString(a.category) || null,
    acDisplay: asString(a.ac_display) || null,
    acBase: numberOrNull(a.ac_base),
    acAddDex: typeof a.ac_add_dexmod === 'boolean' ? a.ac_add_dexmod : null,
    acCapDex: numberOrNull(a.ac_cap_dexmod),
    grantsStealthDisadvantage: typeof a.grants_stealth_disadvantage === 'boolean' ? a.grants_stealth_disadvantage : null,
    strengthScoreRequired: numberOrNull(a.strength_score_required),
  };
}

function armorBodyLines(facts: ArmorFacts): string[] {
  return [
    facts.acDisplay ? `**Armor Class:** ${facts.acDisplay}` : '',
    facts.armorCategory ? `**Category:** ${facts.armorCategory}` : '',
    facts.strengthScoreRequired !== null ? `**Strength:** ${facts.strengthScoreRequired}` : '',
    facts.grantsStealthDisadvantage === true ? '**Stealth:** disadvantage' : '',
  ].filter(Boolean);
}

function mapCondition(row: Record<string, unknown>): MappedRow {
  const descriptions = row.descriptions as Array<Record<string, unknown>> | undefined;
  const desc = Array.isArray(descriptions) ? descriptions.map((d) => asString(d.desc)).filter(Boolean).join('\n\n') : asString(row.desc);
  return {
    slug: asString(row.key) || asString(row.name),
    name: asString(row.name),
    type: 'condition',
    summary: truncate(desc, 300),
    body: desc,
    dataJson: null,
    source: sourceOf(row),
  };
}

/** Renders an array of {name, desc} sub-sections (class features, species traits) as markdown headings. */
function namedSectionsToMarkdown(v: unknown): string {
  if (!Array.isArray(v)) return '';
  return (v as Array<Record<string, unknown>>)
    .map((s) => {
      const name = asString(s?.name);
      const desc = asString(s?.desc);
      if (!name && !desc) return '';
      return name ? `### ${name}\n\n${desc}` : desc;
    })
    .filter(Boolean)
    .join('\n\n');
}

function mapClass(row: Record<string, unknown>): MappedRow {
  const hitDice = asString(row.hit_dice);
  const casterType = asString(row.caster_type);
  const subclassOf = nestedName(row.subclass_of);
  const savingThrows = Array.isArray(row.saving_throws)
    ? (row.saving_throws as Array<Record<string, unknown>>).map((s) => nestedName(s)).filter(Boolean)
    : [];
  const desc = asString(row.desc);
  // v2 classes usually have an empty `desc` — the real prose is the features list.
  const body = [desc, namedSectionsToMarkdown(row.features)].filter(Boolean).join('\n\n');
  return {
    slug: asString(row.key) || asString(row.name),
    name: asString(row.name),
    type: 'class',
    summary: truncate(
      [subclassOf ? `${subclassOf} subclass` : null, hitDice ? `hit dice ${hitDice}` : null, savingThrows.length ? `saves ${savingThrows.join('/')}` : null]
        .filter(Boolean)
        .join(' · ') || desc,
      300,
    ),
    body,
    dataJson: JSON.stringify({ hitDice: hitDice || null, casterType: casterType || null, subclassOf: subclassOf || null, savingThrows }),
    source: sourceOf(row),
  };
}

function mapSpecies(row: Record<string, unknown>): MappedRow {
  const desc = asString(row.desc);
  const traits = Array.isArray(row.traits) ? (row.traits as Array<Record<string, unknown>>) : [];
  const traitNames = traits.map((t) => asString(t?.name)).filter(Boolean);
  const isSubspecies = row.is_subspecies === true;
  // `subspecies_of` is a flat key string (e.g. "srd_halfling"), not a nested object.
  const subspeciesOf = asString(row.subspecies_of);
  return {
    slug: asString(row.key) || asString(row.name),
    name: asString(row.name),
    type: 'race',
    summary: truncate(desc || traitNames.join(' · '), 300),
    body: [desc, namedSectionsToMarkdown(row.traits)].filter(Boolean).join('\n\n'),
    dataJson: JSON.stringify({ isSubspecies, subspeciesOf: subspeciesOf || null, traits: traitNames }),
    source: sourceOf(row),
  };
}

function mapFeat(row: Record<string, unknown>): MappedRow {
  const desc = asString(row.desc);
  const prerequisite = asString(row.prerequisite);
  const benefits = Array.isArray(row.benefits)
    ? (row.benefits as Array<Record<string, unknown>>).map((b) => asString(b?.desc)).filter(Boolean)
    : [];
  const body = [desc, benefits.map((b) => `- ${b}`).join('\n')].filter(Boolean).join('\n\n');
  return {
    slug: asString(row.key) || asString(row.name),
    name: asString(row.name),
    type: 'feat',
    summary: truncate(prerequisite ? `Prerequisite: ${prerequisite}` : desc, 300),
    body,
    dataJson: JSON.stringify({ prerequisite: prerequisite || null, hasPrerequisite: row.has_prerequisite ?? null }),
    source: sourceOf(row),
  };
}

const SECTION_MAPPER: Record<Open5eSection, (row: Record<string, unknown>) => MappedRow> = {
  spells: mapSpell,
  monsters: mapCreature,
  items: mapMagicItem,
  conditions: mapCondition,
  classes: mapClass,
  races: mapSpecies,
  feats: mapFeat,
  weapons: mapWeapon,
  armor: mapArmor,
};

async function fetchWithTimeout(url: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetches one page with retry on transient failures: a request timeout (AbortError) or
 * an HTTP 5xx response. Retries PAGE_RETRY_BACKOFFS_MS.length times with the configured
 * backoff between attempts (1s, then 3s). A 4xx response or a network error that isn't a
 * timeout is NOT retried — those indicate a real problem with the request itself, not a
 * transient blip, and retrying would just waste time before failing anyway.
 */
async function fetchPageWithRetry(url: string, what: string, logger: Open5eImportLogger): Promise<Response> {
  let lastErr: Error | null = null;
  let lastRes: Response | null = null;

  for (let attempt = 0; attempt <= PAGE_RETRY_BACKOFFS_MS.length; attempt++) {
    try {
      const res = await fetchWithTimeout(url);
      if (res.ok) return res;
      if (res.status >= 500 && res.status < 600) {
        lastRes = res;
        lastErr = null;
      } else {
        // 4xx or other non-ok, non-5xx status — not transient, fail immediately.
        return res;
      }
    } catch (err) {
      lastErr = err as Error;
      lastRes = null;
    }

    if (attempt < PAGE_RETRY_BACKOFFS_MS.length) {
      const backoff = PAGE_RETRY_BACKOFFS_MS[attempt];
      const reason = lastErr ? lastErr.message : `HTTP ${lastRes?.status}`;
      logger.warn(
        `[open5e-importer] ${what}: fetch of ${url} failed (${reason}), retrying in ${backoff}ms (attempt ${attempt + 1}/${PAGE_RETRY_BACKOFFS_MS.length})`,
      );
      await sleep(backoff);
    }
  }

  if (lastRes) return lastRes;
  throw lastErr ?? new Error('unknown fetch failure');
}

/** True if `candidate` has the same scheme+host+port as `origin` (both parsed as URLs). */
function isSameOrigin(origin: string, candidate: string): boolean {
  try {
    return new URL(origin).origin === new URL(candidate).origin;
  } catch {
    return false;
  }
}

/**
 * Fetches and parses one list page. `what` names the list in errors and logs, e.g.
 * `section "spells"`. Failures surface as BadRequestException so the caller gets a clean 400
 * instead of a raw fetch error leaking through.
 */
async function fetchOpen5ePage(url: string, what: string, logger: Open5eImportLogger): Promise<Open5ePage> {
  let res: Response;
  try {
    res = await fetchPageWithRetry(url, what, logger);
  } catch (err) {
    throw new BadRequestException(`Failed to fetch Open5e ${what} from ${url}: ${(err as Error).message}`);
  }
  if (!res.ok) {
    throw new BadRequestException(`Open5e ${what} returned HTTP ${res.status} for ${url}`);
  }
  let page: Open5ePage;
  try {
    page = (await res.json()) as Open5ePage;
  } catch (err) {
    throw new BadRequestException(`Open5e ${what} returned invalid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(page?.results)) {
    throw new BadRequestException(`Open5e ${what} response missing "results" array (unexpected shape)`);
  }
  return page;
}

/** Path of the book list that carries licences. Exported for the live smoke, like the section paths. */
export const OPEN5E_DOCUMENTS_PATH = 'documents';

/**
 * Reads the licence and credit of every Open5e book. Call once per install and pass the result
 * to each {@link fetchOpen5eSection}. Anything short of the complete, non-empty list throws:
 * importing without it would leave entries unlicensed, and a reinstall would overwrite good
 * licences with blanks. A failed install changes nothing.
 */
export async function fetchOpen5eDocuments(
  baseUrl: string,
  logger: Open5eImportLogger = consoleLogger,
): Promise<Open5eDocuments> {
  const what = 'documents list (needed for licences)';
  const documents = new Map<string, Open5eProvenance>();
  let url: string | null = `${baseUrl.replace(/\/$/, '')}/${OPEN5E_DOCUMENTS_PATH}/?limit=${PAGE_LIMIT}`;
  for (let pages = 0; url; pages += 1) {
    if (pages >= MAX_PAGES_PER_SECTION || !isSameOrigin(baseUrl, url)) {
      throw new BadRequestException(`Open5e ${what} could not be read to the end: stopped at ${url}`);
    }
    const page: Open5ePage = await fetchOpen5ePage(url, what, logger);
    for (const raw of page.results) {
      const doc = asRecord(raw);
      const key = asString(doc?.key).toLowerCase();
      if (doc && key) documents.set(key, documentProvenance(doc));
    }
    url = page.next;
  }
  if (documents.size === 0) {
    throw new BadRequestException(`Open5e ${what} is empty`);
  }
  return documents;
}

/**
 * Fetches and maps one section's entries, paginating until either the API
 * runs out of pages or MAX_ENTRIES_PER_SECTION is hit (size cap so a single
 * install can't pull unbounded data from a third-party API into our DB).
 * Network/parse failures are wrapped as BadRequestException so the caller
 * gets a clean 400 instead of a raw fetch error leaking through.
 *
 * Hardening measures beyond the original implementation:
 *  - **Pagination guard**: `page.next` is only followed if it's same-origin as the
 *    configured `baseUrl`. A misbehaving or compromised upstream returning a
 *    cross-origin `next` link (accidentally or maliciously) can't redirect this
 *    server into fetching from an arbitrary third party using our request budget/timeout.
 *    Pagination just stops (not an error — whatever was collected so far is returned).
 *  - **Skip accounting**: malformed rows (mapper throw) and any refused cross-origin
 *    `next` page are counted and reported via `logger.warn` once at the end of the
 *    section, instead of disappearing silently.
 *  - **Retry on transient failure**: each page fetch gets up to 2 retries (1s, then 3s
 *    backoff) on a request timeout or HTTP 5xx before giving up — real Open5e pages have
 *    been observed taking 6-11s, and occasional 5xx blips shouldn't fail an entire import.
 *  - **Page cap**: at most MAX_PAGES_PER_SECTION pages are followed regardless of the
 *    entry cap, so a `next`-link cycle or perpetually tiny pages can't loop unbounded.
 *  - **Per-section count log**: the number of entries (and pages) imported is logged for
 *    every section via `logger.info`, so an empty/short section is visible in the logs
 *    rather than silently absent (issue #53).
 */
export async function fetchOpen5eSection(
  baseUrl: string,
  section: Open5eSection,
  documents: Open5eDocuments,
  logger: Open5eImportLogger = consoleLogger,
): Promise<Open5eSectionResult> {
  const path = OPEN5E_SECTION_TO_PATH[section];
  const mapper = SECTION_MAPPER[section];
  // De-dupe same-name rows across Open5e documents (issue #143): a section is a single
  // entry type, so keying by lowercased name is keying by (name,type). We keep the
  // most-canonical source per name (see documentRank) — first the SRD 5.1 baseline, then
  // other SRD documents, then third-party books — so one clean "Fireball"/"Goblin" lands
  // instead of a triplicate. Insertion order is preserved for stable search ranking.
  const byName = new Map<string, { entry: MappedRow; rank: number; documentKey: string }>();
  let skippedCount = 0;
  let truncated = false;
  let dedupedCount = 0;
  let pagesFetched = 0;
  let url: string | null = `${baseUrl.replace(/\/$/, '')}/${path}/?limit=${PAGE_LIMIT}`;

  while (url && byName.size < MAX_ENTRIES_PER_SECTION) {
    if (pagesFetched >= MAX_PAGES_PER_SECTION) {
      logger.warn(
        `[open5e-importer] section "${section}": hit page cap (${MAX_PAGES_PER_SECTION} pages) after ${byName.size} entries — stopping pagination`,
      );
      // Truncation, NOT a dropped row: tracked on its own flag so the skip count keeps meaning
      // "rows discarded" while rules.service's manifestIsComplete() still sees that this fetch
      // may have left entries behind and must not authorise deletion.
      truncated = true;
      break;
    }
    pagesFetched += 1;
    const page: Open5ePage = await fetchOpen5ePage(url, `section "${section}"`, logger);
    for (const row of page.results) {
      let entry: MappedRow;
      let rank: number;
      let documentKey: string;
      try {
        entry = mapper(row);
        rank = documentRank(row);
        documentKey = statedDocumentKey(row);
      } catch {
        // Skip a single malformed row rather than failing the whole import.
        skippedCount += 1;
        continue;
      }
      const key = entry.name.trim().toLowerCase();
      const existing = byName.get(key);
      if (existing) {
        // A same-name row from another document — collapse it, keeping the better source.
        dedupedCount += 1;
        if (rank < existing.rank) byName.set(key, { entry, rank, documentKey });
      } else {
        if (byName.size >= MAX_ENTRIES_PER_SECTION) break;
        byName.set(key, { entry, rank, documentKey });
      }
    }

    if (page.next && !isSameOrigin(baseUrl, page.next)) {
      skippedCount += 1;
      logger.warn(
        `[open5e-importer] section "${section}": refusing to follow cross-origin pagination link (base=${baseUrl}, next=${page.next}) — stopping pagination`,
      );
      url = null;
    } else {
      url = page.next;
    }
  }

  const unlicensed = new Map<string, number>();
  const entries = [...byName.values()].map(({ entry, documentKey }): ImportedEntry => {
    const provenance = documents.get(documentKey) ?? UNKNOWN_DOCUMENT;
    if (provenance.license === OPEN5E_UNKNOWN_LICENSE) {
      unlicensed.set(documentKey, (unlicensed.get(documentKey) ?? 0) + 1);
    }
    return { ...entry, ...provenance };
  });
  if (unlicensed.size > 0) {
    const books = [...unlicensed].map(([key, count]) => `${key || '(no document)'} (${count})`).join(', ');
    logger.warn(
      `[open5e-importer] section "${section}": Open5e lists no licence for the book(s) ${books} — those entries are marked "${OPEN5E_UNKNOWN_LICENSE}"`,
    );
  }

  // Always report a per-section import count (issue #53: silent empty sections were the
  // symptom — an explicit count per section makes an empty/short section visible in logs).
  logger.info(
    `[open5e-importer] section "${section}": imported ${entries.length} entries across ${pagesFetched} page(s)` +
      (dedupedCount > 0 ? ` (de-duped ${dedupedCount} same-name row(s) from other documents)` : ''),
  );
  if (skippedCount > 0) {
    logger.warn(`[open5e-importer] section "${section}": imported ${entries.length} entries, skipped ${skippedCount} row(s)`);
  }

  return { entries, skippedCount, dedupedCount, truncated };
}

export function entryTypeForSection(section: Open5eSection): RuleEntryType {
  return SECTION_TO_ENTRY_TYPE[section];
}

export const ALL_OPEN5E_SECTIONS: Open5eSection[] = ['spells', 'monsters', 'items', 'conditions', 'classes', 'races', 'feats', 'weapons', 'armor'];
