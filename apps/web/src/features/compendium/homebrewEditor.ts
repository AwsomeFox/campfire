import { DAMAGE_LETTERS, damagePartAmount, parseCr, readDamageAmount, readDamageList, ruleSystemAdapter, statblockPresentation } from '@campfire/schema';

export type HomebrewEditorDraft = { name: string; slug: string; type: string; summary: string; body: string; rightsStatus: string; license: string; attribution: string; author?: string; sourceUrl: string; dataJson: string };
const STRUCTURED_KEYS: Record<string, readonly string[]> = {
  spell: ['level', 'school', 'castingTime', 'range', 'duration'],
  monster: ['ac', 'hp', 'cr', 'abilities', 'actions'],
  item: ['category', 'rarity', 'weight', 'value'],
  other: [],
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
export function serializeHomebrewEditor(draft: HomebrewEditorDraft, structured: Record<string, string>, raw: boolean): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (draft.sourceUrl && !/^https?:\/\//i.test(draft.sourceUrl)) return { ok: false, error: 'Source URL must be http(s).' };
  if (draft.rightsStatus === 'open_licensed' && (!draft.license.trim() || (!draft.attribution.trim() && !draft.author?.trim()) || !draft.sourceUrl.trim())) return { ok: false, error: 'Open-licensed work requires license, attribution, and source URL.' };
  if (draft.rightsStatus === 'permission_granted' && !draft.attribution.trim() && !draft.author?.trim()) return { ok: false, error: 'Permission-granted work requires attribution or author.' };
  let data: Record<string, unknown>;
  if (raw) { try { const value: unknown = JSON.parse(draft.dataJson); if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error(); data = value as Record<string, unknown>; } catch { return { ok: false, error: 'Raw data must be a JSON object.' }; } }
  else { const allowed = new Set(STRUCTURED_KEYS[draft.type] ?? STRUCTURED_KEYS.other); data = Object.fromEntries(Object.entries(structured).filter(([key, value]) => allowed.has(key) && value.trim() !== '')); for (const key of ['level', 'ac', 'hp', 'cr', 'weight', 'value']) if (typeof data[key] === 'string') { const n = Number(data[key]); if (Number.isFinite(n)) data[key] = n; else if (key !== 'cr' || parseCr(data[key]) === null) return { ok: false, error: key === 'cr' ? 'The rating must be a number, or written like 1/4 or 3+1.' : `${key} must be a number.` }; } for (const key of ['abilities', 'actions']) if (typeof data[key] === 'string') try { data[key] = JSON.parse(data[key] as string); } catch { return { ok: false, error: `${key} must be valid JSON.` }; } if (Array.isArray(data.actions)) data.actions = data.actions.map(withDamageList); }
  return { ok: true, value: { ...draft, data, dataJson: undefined } };
}

/** What the creature form calls the rating, and which way it says armor class counts, in the campaign's game. */
export function creatureFormFor(campaign: { ruleSystem?: string | null; customMechanicsProfile?: unknown } | undefined) {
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
