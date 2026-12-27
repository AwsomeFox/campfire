import { DAMAGE_LETTERS, damagePartAmount, parseCr, readDamageAmount, readDamageList, ruleSystemAdapter, statblockPresentation, type MonsterStatblockData } from '@campfire/schema';

export type HomebrewEditorDraft = { name: string; slug: string; type: string; summary: string; body: string; rightsStatus: string; license: string; attribution: string; author?: string; sourceUrl: string; dataJson: string };
const STRUCTURED_KEYS: Record<string, readonly string[]> = {
  spell: ['level', 'school', 'castingTime', 'range', 'duration'],
  monster: ['ac', 'hp', 'cr', 'abilities', 'actions'],
  item: ['category', 'rarity', 'weight', 'value'],
};
const damageTypeName = (type: string): string => {
  const name = type.trim().replace(/ damage$/i, '');
  return DAMAGE_LETTERS[name.toLowerCase()] ?? name;
};
/** A fight cannot use an attack whose damage type is longer. */
const MAX_DAMAGE_TYPE = 24;
/**
 * Damage typed as text ("1d6+1 slashing"), as the list a fight reads. A bonus or type written beside it belongs to the
 * whole roll. Text that is not a plain roll, that disagrees with those fields or has them twice stays as typed.
 */
function withDamageList(action: unknown): unknown {
  if (!action || typeof action !== 'object' || !('damage' in action) || typeof action.damage !== 'string') return action;
  const { damage, damageBonus, damage_bonus, damageType, damage_type, ...rest } = action as Record<string, unknown> & { damage: string };
  if ((damageBonus !== undefined && damage_bonus !== undefined) || (damageType !== undefined && damage_type !== undefined)) return action;
  const bonus = damageBonus ?? damage_bonus ?? 0;
  const type = damageType ?? damage_type ?? '';
  const flat = typeof bonus === 'number' || typeof bonus === 'string' ? Number(bonus) : NaN;
  let parts = readDamageList(damage)?.map((part) => ({ ...part, type: damageTypeName(part.type) }));
  if (!parts || !Number.isInteger(flat) || typeof type !== 'string') return action;
  const named = damageTypeName(type);
  if (flat || named) {
    const whole = parts.length === 1 ? parts[0] : readDamageAmount(damage);
    if (!whole || (flat && whole.flat) || (named && whole.type && named.toLowerCase() !== whole.type.toLowerCase())) return action;
    parts = [{ ...whole, flat: whole.flat + flat, type: whole.type || named }];
  }
  if (parts.some((part) => part.type.length > MAX_DAMAGE_TYPE)) return action;
  return { ...rest, damage: parts.map((part) => ({ expression: damagePartAmount(part), type: part.type })) };
}
type HomebrewData = Record<string, unknown>;
type HomebrewCampaign = { ruleSystem?: string | null; customMechanicsProfile?: unknown } | undefined;

/** Saved creatures can hold these fields under other names, and which of them count depends on the game. */
const CREATURE_FIELDS: Record<string, { slot: keyof MonsterStatblockData; names: readonly string[] }> = {
  ac: { slot: 'armorClass', names: ['ac', 'armorClass', 'armor_class', 'armorClassAscending', 'ascendingArmorClass', 'aac', 'kac', 'kineticArmorClass', 'kinetic_armor_class', 'defenses', 'defense'] },
  hp: { slot: 'hitPoints', names: ['hp', 'hitPoints', 'hit_points'] },
  cr: { slot: 'challengeRating', names: ['cr', 'challengeRating', 'challenge_rating', 'level', 'hitDice', 'hit_dice', 'hd'] },
  abilities: { slot: 'abilityScores', names: ['abilities', 'abilityScores', 'ability_scores', 'abilityMods', 'ability_mods', 'attributes'] },
  actions: { slot: 'actions', names: ['actions', 'attacks', 'tactics'] },
};
/** The same for spells and items, whose page lists every name. The first one that has a value counts. */
const FACT_FIELDS: Record<string, readonly string[]> = {
  level: ['level', 'rank'],
  castingTime: ['castingTime', 'casting_time', 'cast'],
  range: ['range', 'range_text'],
  category: ['itemCategory', 'category'],
};
const JSON_FIELDS = ['abilities', 'actions'];
const asText = (value: unknown): string => (value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value));
/** `abilities` can also hold special abilities, which are not ability scores. */
const isScores = (value: unknown): boolean =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).some((score) => /^\s*[+-]?\d+\s*$/.test(String(score)));

/** The names under which the campaign's game reads a form field from this data, the one that counts, and its value. */
function findField(data: HomebrewData, field: string, campaign: HomebrewCampaign) {
  const creature = CREATURE_FIELDS[field];
  const known = creature?.names ?? FACT_FIELDS[field] ?? [field];
  const read = (part: HomebrewData): unknown =>
    creature
      ? ruleSystemAdapter(campaign?.ruleSystem, campaign?.customMechanicsProfile).mapStatblock(part)[creature.slot]
      : known.map((name) => part[name]).find((value) => asText(value).trim());
  const counts = (name: string, value: unknown): boolean => (name !== 'abilities' || isScores(value)) && read({ [name]: value }) != null;
  const names = known.filter((name) => counts(name, data[name]));
  const together = asText(read(Object.fromEntries(names.map((name) => [name, data[name]]))));
  const name = names.find((one) => asText(read({ [one]: data[one] })) === together) ?? field;
  const value = read({ [name]: data[name] });
  // A number is shown the way the game counts it: old-school armor class can be stored the other way round.
  return { read, counts, known, names, name, value: typeof value === 'number' ? value : data[name] };
}

function fieldText(data: HomebrewData, field: string, campaign: HomebrewCampaign): string {
  const { value } = findField(data, field, campaign);
  return value != null && JSON_FIELDS.includes(field) ? JSON.stringify(value) : asText(value);
}

/**
 * Set a form field, or remove it. It goes under the name the data already uses if the game reads the value there, else
 * under one where it does, and no other name for it is left. What only shares a name stays: a second list of attacks,
 * and special abilities.
 */
function withField(data: HomebrewData, field: string, value: unknown, campaign: HomebrewCampaign): HomebrewData {
  const { read, counts, known, names, name } = findField(data, field, campaign);
  const next = { ...data };
  const old = field === 'actions' ? [name] : [...names, name, ...(field !== 'abilities' || isScores(data[field]) ? [field] : [])];
  for (const one of old) {
    delete next[one];
    // Open Legend keeps its armor class (Guard) among the other defenses.
    if (one === 'defenses' || one === 'defense') next[one] = { ...(data[one] as object), guard: undefined, Guard: undefined };
  }
  if (value === undefined) return next;
  const fits = (one: string): boolean => {
    if (field === 'abilities' && !isScores(value)) return false;
    return JSON_FIELDS.includes(field) ? counts(one, value) : asText(read({ [one]: value })) === asText(value);
  };
  next[[name, field, ...known].find(fits) ?? name] = value;
  return next;
}

/** What the form's fields show for saved data. */
export function homebrewFormFields(data: HomebrewData, campaign: HomebrewCampaign): Record<string, string> {
  return Object.fromEntries(Object.values(STRUCTURED_KEYS).flat().map((field) => [field, fieldText(data, field, campaign)]));
}

/** The data as edited: the raw text, or that text with the changes made in the form's fields. */
export function editedHomebrewData(draft: Pick<HomebrewEditorDraft, 'type' | 'dataJson'>, structured: Record<string, string>, raw: boolean, campaign: HomebrewCampaign): { ok: true; data: HomebrewData } | { ok: false; error: string } {
  let data: HomebrewData;
  try { const value: unknown = JSON.parse(draft.dataJson); if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error(); data = value as HomebrewData; } catch { return { ok: false, error: 'Raw data must be a JSON object.' }; }
  if (raw) return { ok: true, data };
  for (const field of STRUCTURED_KEYS[draft.type] ?? []) {
    const typed = (structured[field] ?? '').trim();
    if (typed === fieldText(data, field, campaign).trim()) continue;
    let value: unknown = typed || undefined;
    if (typed && ['level', 'ac', 'hp', 'cr', 'weight', 'value'].includes(field)) {
      const n = Number(typed);
      if (Number.isFinite(n)) value = n;
      else if (field !== 'cr' || parseCr(typed) === null) return { ok: false, error: field === 'cr' ? 'The rating must be a number, or written like 1/4 or 3+1.' : `${field} must be a number.` };
    }
    if (typed && JSON_FIELDS.includes(field)) try { value = JSON.parse(typed); } catch { return { ok: false, error: `${field} must be valid JSON.` }; }
    data = withField(data, field, value, campaign);
  }
  if (draft.type === 'monster') {
    const { name, value } = findField(data, 'actions', campaign);
    if (Array.isArray(value)) data = { ...data, [name]: value.map(withDamageList) };
  }
  return { ok: true, data };
}

export function serializeHomebrewEditor(draft: HomebrewEditorDraft, structured: Record<string, string>, raw: boolean, campaign?: HomebrewCampaign): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (draft.sourceUrl && !/^https?:\/\//i.test(draft.sourceUrl)) return { ok: false, error: 'Source URL must be http(s).' };
  if (draft.rightsStatus === 'open_licensed' && (!draft.license.trim() || (!draft.attribution.trim() && !draft.author?.trim()) || !draft.sourceUrl.trim())) return { ok: false, error: 'Open-licensed work requires license, attribution, and source URL.' };
  if (draft.rightsStatus === 'permission_granted' && !draft.attribution.trim() && !draft.author?.trim()) return { ok: false, error: 'Permission-granted work requires attribution or author.' };
  const edited = editedHomebrewData(draft, structured, raw, campaign);
  return edited.ok ? { ok: true, value: { ...draft, data: edited.data, dataJson: undefined } } : edited;
}

/** What the creature form calls the rating, and which way it says armor class counts, in the campaign's game. */
export function creatureFormFor(campaign: HomebrewCampaign) {
  const { acMode } = ruleSystemAdapter(campaign?.ruleSystem, campaign?.customMechanicsProfile);
  return {
    ratingLabel: acMode ? statblockPresentation(campaign?.ruleSystem).rating.full : 'CR',
    acHint: acMode ? (`compendium.homebrewAc.${acMode}` as const) : null,
  };
}

export function importExpectedUpdatedAt(rows: Array<{ slug: string; conflict: { updatedAt: string } | null }>): Record<string, string> {
  return Object.fromEntries(rows.flatMap((row) => row.conflict ? [[row.slug, row.conflict.updatedAt] as const] : []));
}

export function shouldRenderCompendiumResults(opts: { campaignResolved: boolean; homebrewCount: number; hasGlobalPack: boolean }): boolean {
  return opts.campaignResolved && (opts.hasGlobalPack || opts.homebrewCount > 0);
}

export function ruleEntryIconEndpoint(apiRoot: string, campaignId: number, entry: { id: number; campaignId?: number | null }): string {
  return entry.campaignId ? `${apiRoot}/campaigns/${campaignId}/homebrew/${entry.id}` : `${apiRoot}/rules/entries/${entry.id}`;
}
