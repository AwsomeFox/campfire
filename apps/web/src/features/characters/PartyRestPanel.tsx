import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Character, DeathState } from '@campfire/schema';
import { adapterConditionLabel } from '../../lib/adapterVocabularyLabel';
import { API, api, ApiError } from '../../lib/api';
import { Btn, Card, ErrorNote } from '../../components/ui';

type Preview = { previewToken: string; runningCombatantCharacterIds: number[]; failures: Array<{ characterName: string; detail: string }>; characters: Array<{ characterId: number; name: string; hp: { before: number; after: number; tempBefore: number; tempAfter: number }; deathState: { before: DeathState; after: DeathState }; hitDiceSpent: number; hitDiceRolls: number[]; conditionsCleared: string[]; conditionsKept: string[]; resources: Record<string, { before: number; after: number }>; spellSlots: Record<string, { before: number; after: number }> }> };

/** Focused, native-control party recovery flow. The server remains authoritative for deltas. */
export function PartyRestPanel({ campaignId, characters, onClose, onApplied }: { campaignId: number; characters: Character[]; onClose: () => void; onApplied: () => void }) {
  const { t } = useTranslation();
  const [kind, setKind] = useState<'short' | 'long' | 'custom'>('long');
  const [selected, setSelected] = useState(() => new Set(characters.filter((c) => c.status === 'active' && c.deathState !== 'dead').map((c) => c.id)));
  const [preview, setPreview] = useState<Preview | null>(null);
  const [customKeys, setCustomKeys] = useState<string[]>([]);
  const [shortOptions, setShortOptions] = useState<Record<number, { spendHitDice?: number; hitDie?: number }>>({});
  const [combatAck, setCombatAck] = useState(false);
  const [applied, setApplied] = useState<{ batchId: number; key: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ids = [...selected];
  const change = (before: number | string, after: number | string) => t('characters.rest.change', { before, after });
  const changes = (values: Record<string, { before: number; after: number }>) =>
    Object.entries(values).map(([key, value]) => `${key}: ${change(value.before, value.after)}`).join(', ') || t('characters.rest.unchanged');
  const death = (state: DeathState) => t(`characters.rest.death.${state}`);
  const conditions = (names: string[]) => names.map((name) => adapterConditionLabel(t, name)).join(', ') || t('characters.rest.none');
  async function makePreview() {
    setBusy(true); setError(null);
    try { setPreview(await api.post<Preview>(`${API}/campaigns/${campaignId}/characters/rest/preview`, kind === 'short' ? { kind, characterIds: ids, perCharacter: Object.fromEntries(Object.entries(shortOptions).filter(([id]) => selected.has(Number(id)))) } : kind === 'custom' ? { kind, characterIds: ids, customResourceKeys: customKeys } : { kind, characterIds: ids })); }
    catch (err) { setError(err instanceof ApiError ? err.message : t('characters.rest.previewFailed')); }
    finally { setBusy(false); }
  }
  async function apply() {
    if (!preview) return;
    setBusy(true); setError(null);
    try { const result = await api.post<{ batchId: number }>(`${API}/campaigns/${campaignId}/characters/rest/apply`, { previewToken: preview.previewToken, idempotencyKey: `party-rest-${preview.previewToken}`, acknowledgeRunningCombatants: combatAck }); setApplied({ batchId: result.batchId, key: `undo-${preview.previewToken}` }); onApplied(); }
    catch (err) { if (err instanceof ApiError && err.status === 409) { setPreview(null); setCombatAck(false); } setError(err instanceof ApiError ? err.message : t('characters.rest.applyFailed')); }
    finally { setBusy(false); }
  }
  return <Card className="space-y-3" aria-labelledby="party-rest-title">
    <div className="flex justify-between gap-2"><h2 id="party-rest-title" className="font-bold text-white text-sm">{t('characters.party.rest')}</h2><Btn type="button" onClick={onClose}>{t('common.close')}</Btn></div>
    {error && <ErrorNote message={error} />}
    <fieldset><legend className="text-sm font-medium">{t('characters.rest.kind')}</legend>{(['short', 'long', 'custom'] as const).map((value) => <label key={value} className="mr-3"><input type="radio" name="party-rest-kind" checked={kind === value} onChange={() => { setKind(value); setPreview(null); setCombatAck(false); }} /> {value === 'custom' ? t('characters.rest.custom') : t(`characters.rest.${value}`)}</label>)}</fieldset>
    {kind === 'custom' && <fieldset><legend className="text-sm font-medium">{t('characters.rest.resources')}</legend>{[...new Set(characters.flatMap((c) => Object.keys(c.resources)))].map((key) => <label key={key} className="mr-3"><input type="checkbox" checked={customKeys.includes(key)} onChange={() => { setCustomKeys((old) => old.includes(key) ? old.filter((v) => v !== key) : [...old, key]); setPreview(null); setCombatAck(false); }} /> {key}</label>)}</fieldset>}
    {kind === 'short' && <fieldset><legend className="text-sm font-medium">{t('characters.rest.hitDice')}</legend>{characters.filter((c) => selected.has(c.id)).map((c) => <div key={c.id}><label>{t('characters.rest.dice', { name: c.name })} <input aria-label={t('characters.rest.diceName', { name: c.name })} type="number" min="0" value={shortOptions[c.id]?.spendHitDice ?? 0} onChange={(e) => { setShortOptions((old) => ({ ...old, [c.id]: { ...old[c.id], spendHitDice: Number(e.target.value) } })); setPreview(null); setCombatAck(false); }} /></label><label> {t('characters.rest.dieSize')} <input aria-label={t('characters.rest.dieSizeName', { name: c.name })} type="number" min="2" value={shortOptions[c.id]?.hitDie ?? ''} onChange={(e) => { setShortOptions((old) => ({ ...old, [c.id]: { ...old[c.id], hitDie: e.target.value ? Number(e.target.value) : undefined } })); setPreview(null); setCombatAck(false); }} /></label></div>)}</fieldset>}
    <fieldset><legend className="text-sm font-medium">{t('characters.rest.participants')}</legend><label className="block"><input type="checkbox" checked={selected.size === characters.filter((c) => c.status === 'active' && c.deathState !== 'dead').length} onChange={(e) => { setSelected(e.target.checked ? new Set(characters.filter((c) => c.status === 'active' && c.deathState !== 'dead').map((c) => c.id)) : new Set()); setPreview(null); setCombatAck(false); }} /> {t('characters.rest.selectEligible')}</label>{characters.map((c) => <label key={c.id} className="block"><input type="checkbox" disabled={c.deathState === 'dead'} checked={selected.has(c.id)} onChange={() => { setSelected((old) => { const next = new Set(old); if (next.has(c.id)) next.delete(c.id); else next.add(c.id); return next; }); setPreview(null); setCombatAck(false); }} /> {c.deathState === 'dead' ? t('characters.rest.deadUnavailable', { name: c.name }) : c.status !== 'active' ? `${c.name} (${t(`characters.statusWord.${c.status}`)})` : c.name}</label>)}</fieldset>
    {!applied && (!preview ? <Btn type="button" disabled={busy || ids.length === 0 || (kind === 'custom' && customKeys.length === 0)} onClick={() => void makePreview()}>{t('characters.rest.preview')}</Btn> : <><div aria-live="polite">{preview.failures.map((f) => <p key={f.characterName}>{f.detail}</p>)}{preview.characters.map((p) => <div key={p.characterId}><strong>{p.name}</strong>: {t('characters.rest.outcome', {
      hp: change(p.hp.before, p.hp.after), temp: change(p.hp.tempBefore, p.hp.tempAfter), death: change(death(p.deathState.before), death(p.deathState.after)),
      cleared: conditions(p.conditionsCleared), kept: conditions(p.conditionsKept),
      spent: p.hitDiceSpent, rolls: p.hitDiceRolls.join(', '), slots: changes(p.spellSlots), resources: changes(p.resources),
    })}</div>)}</div>{preview.runningCombatantCharacterIds.length > 0 && <label className="block"><input type="checkbox" checked={combatAck} onChange={(e) => setCombatAck(e.target.checked)} /> {t('characters.rest.acknowledge')}</label>}<Btn type="button" disabled={busy || preview.failures.length > 0 || (preview.runningCombatantCharacterIds.length > 0 && !combatAck)} onClick={() => void apply()}>{t('characters.rest.apply')}</Btn></>)}
    {applied && <Btn type="button" disabled={busy} onClick={() => { setBusy(true); void api.post(`${API}/campaigns/${campaignId}/characters/rest/${applied.batchId}/undo`, { idempotencyKey: applied.key }).then(() => { setApplied(null); setPreview(null); setCombatAck(false); onApplied(); }).catch((err) => setError(err instanceof ApiError ? err.message : t('characters.rest.undoFailed'))).finally(() => setBusy(false)); }}>{t('characters.rest.undo')}</Btn>}
  </Card>;
}
