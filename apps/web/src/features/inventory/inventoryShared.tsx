/**
 * Shared inventory item UI — used by the campaign Inventory page and character
 * sheet inventory section (issue #454).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { Character, CharacterAction, InventoryItem, PartyCharacter, RuleEntry } from '@campfire/schema';
import { api, API, ApiError, translateApiError } from '../../lib/api';
import { useAnnounce } from '../../components/Announcer';
import { Card, Btn, TextInput, Skeleton } from '../../components/ui';
import { UIIcon } from '../../components/UIIcon';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Field } from '../../components/Field';
import {
  INVENTORY_ADD_PREFIX,
  INVENTORY_FIELD,
} from '../../components/formFieldLabels';
import { GameIcon } from '../../components/GameIcon';
import { entityTargetProps } from '../../lib/entityLinks';
import { IconPicker } from '../../components/IconPicker';
import { Markdown } from '../../components/Markdown';
import { getIcon } from '../../lib/icons';
import { defaultItemIconSlug, itemIconSlug } from '../../lib/inventoryIcons';
import { parseLocalizedInteger, parseLocalizedNumber } from '../../lib/i18nNumbers';
import { useFormattingLocale, formatNumber, formatNumberForEditing } from '../../lib/format';
import { UI_ICON_SIZE } from '../../lib/uiIcons';
import { useDialog } from '../../components/useDialog';
import { ruleEntryIconSlug } from '../../lib/ruleEntryIcon';
import { EntryFacts, hasEntryFacts } from '../../components/EntryFacts';

/** Add-item quantity bounds (issue #459). */
export const ITEM_QTY_MIN = 0;
export const ITEM_QTY_MAX = 1_000_000;
export const ITEM_QTY_STEP = 1;

export function newIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * What a mutation actually did, handed to `onChanged` so a caller does not have to refetch
 * to learn it. A caller that only refetches may ignore it entirely.
 *
 * Without this, a successful equip whose follow-up GET failed left every other view of the
 * item stale — the card showed the new state from its own `committed`, while a parent that
 * derives from the fetched list kept the old one (Codex review on #2115).
 */
export type InventoryItemChange =
  /**
   * `displacedId` is the OTHER item a slot swap unequipped. The server does both halves
   * atomically but returns only the newly equipped one, so without this a consumer applying
   * the response still believes the incumbent is equipped — and would offer two
   * slot-conflicting items at once until a refetch happened to succeed.
   */
  | { readonly updated: InventoryItem; readonly displacedId?: number }
  | { readonly created: InventoryItem }
  | { readonly deletedId: number };

export function ItemSection({
  title,
  icon,
  items,
  characters,
  writableOwners,
  canEditItem,
  onChanged,
  partyStashTitle,
  embedded,
}: {
  title: string;
  icon: string;
  items: InventoryItem[];
  characters: Pick<PartyCharacter, 'id' | 'name'>[];
  writableOwners: Character[];
  canEditItem: (item: InventoryItem) => boolean;
  onChanged: (change?: InventoryItemChange) => void;
  partyStashTitle: string;
  /** When true, omit the outer Card wrapper (embedded in another card). */
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  if (items.length === 0 && title !== partyStashTitle) return null;

  // Issue #2157: a plain sum of weight*qty across this section's items — no encumbrance
  // threshold or "carried / unencumbered" comparison, since that needs a per-rule-system
  // limit from the adapter (several registered adapters have no encumbrance concept at
  // all) and is left for a follow-up. Omitted entirely when nobody in this section has
  // set a weight, so a table that never uses the field sees no new UI at all.
  const totalWeight = items.reduce((sum, item) => sum + item.weight * item.qty, 0);

  const body = (
    <>
      <h2 className="flex items-center gap-2 font-bold text-white text-sm">
        <GameIcon slug={icon} size={UI_ICON_SIZE.sm} className="shrink-0" /> <span className="min-w-0">{title}</span>
        {totalWeight > 0 && (
          <span className="text-xs font-normal text-secondary" data-testid="inventory-section-weight">
            {t('inventory.fields.weight.sectionTotal', { weight: formatNumber(totalWeight, { maximumFractionDigits: 2 }) })}
          </span>
        )}
      </h2>
      {items.length === 0 ? (
        <p className="text-sm text-secondary">{t('inventory.empty')}</p>
      ) : (
        <ul className="divide-y" style={{ borderColor: 'var(--color-neutral-800)' }}>
          {items.map((item) => (
            <ItemRow
              key={item.id}
              item={item}
              editable={canEditItem(item)}
              characters={characters}
              writableOwners={writableOwners}
              onChanged={onChanged}
            />
          ))}
        </ul>
      )}
    </>
  );

  if (embedded) return <div className="space-y-2">{body}</div>;
  return <Card className="space-y-2">{body}</Card>;
}

export function ItemRow({
  item,
  editable,
  characters,
  writableOwners,
  onChanged,
}: {
  item: InventoryItem;
  editable: boolean;
  characters: Pick<PartyCharacter, 'id' | 'name'>[];
  writableOwners: Character[];
  onChanged: (change?: InventoryItemChange) => void;
}) {
  const { t } = useTranslation();
  const announce = useAnnounce();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickingIcon, setPickingIcon] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [committed, setCommitted] = useState(item);
  useEffect(() => {
    setCommitted(item);
  }, [item]);

  // Weight editor (issue #2157) — a compact inline number field, committed on blur like the
  // icon/notes fields elsewhere on this row, rather than a separate save button. Draft state
  // is reset from `committed.weight` whenever the item changes so a stale edit never survives
  // a concurrent update from another player.
  //
  // Issue #2179 review: the draft MUST be seeded/reset with `formatNumberForEditing`, not
  // plain `String(...)`. `String()` always emits an ASCII `.` decimal, but `commitWeight`
  // below re-parses this draft with the ACTIVE locale's separators — in a comma-decimal
  // locale, `.` reads as a GROUPING character and gets stripped before parsing, so
  // `String(7.25)` silently round-trips as the integer 725 on the next blur. No error, no
  // visible sign anything is wrong — just a value 100x too large persisted to the server.
  // `formatNumberForEditing` emits the same decimal separator `parseLocalizedNumber` expects
  // for this locale, so the round-trip is lossless instead of silently corrupting.
  const formatLocale = useFormattingLocale();
  const [weightDraft, setWeightDraft] = useState(formatNumberForEditing(committed.weight, formatLocale));
  const [weightError, setWeightError] = useState<string | null>(null);
  useEffect(() => {
    setWeightDraft(formatNumberForEditing(committed.weight, formatLocale));
    setWeightError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resetting on the SERVER value
    // changing, deliberately not on formatLocale — a live locale switch must not clobber an
    // in-progress edit; it only takes effect the next time this item's weight itself changes.
  }, [committed.weight]);

  async function commitWeight() {
    const parsed = parseLocalizedNumber(weightDraft, formatLocale);
    if (!parsed.ok) {
      setWeightError(parsed.error);
      return;
    }
    if (parsed.value < 0 || parsed.value > 10_000) {
      setWeightError(t('inventory.fields.weight.rangeError'));
      return;
    }
    setWeightError(null);
    setWeightDraft(formatNumberForEditing(parsed.value, formatLocale));
    if (parsed.value === committed.weight) return;
    await patch({ weight: parsed.value });
  }

  // Equip/unequip (issue #1901) — a character-owned item can carry an authored
  // `equippedAction` that surfaces as a usable combat action once equipped (server-side,
  // action-resolver.service.ts). `equipSlot` is a free string (not an enum, see
  // packages/schema), so the slot input below is plain text with common-slot suggestions.
  const [equipOpen, setEquipOpen] = useState(false);
  const [slotDraft, setSlotDraft] = useState('');
  const [equipBusy, setEquipBusy] = useState(false);
  const [equipError, setEquipError] = useState<string | null>(null);
  const [slotConflict, setSlotConflict] = useState<{ itemId: number; itemName: string; slot: string } | null>(null);
  const slotSuggestionsMap = t('inventory.equip.slotSuggestions', { returnObjects: true }) as Record<string, string>;
  const slotSuggestions = useMemo(() => Object.values(slotSuggestionsMap ?? {}), [slotSuggestionsMap]);

  async function submitEquip(slot: string) {
    const trimmed = slot.trim();
    if (!trimmed) {
      setEquipError(t('inventory.equip.slotRequired'));
      return;
    }
    setEquipBusy(true);
    setEquipError(null);
    try {
      const updated = await api.patch<InventoryItem>(`${API}/inventory/${committed.id}`, { equipped: true, equipSlot: trimmed });
      setCommitted(updated);
      setSlotConflict(null);
      setEquipOpen(false);
      onChanged({ updated });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'INVENTORY_SLOT_CONFLICT' && err.conflictingItemId != null) {
        setSlotConflict({ itemId: err.conflictingItemId, itemName: err.conflictingItemName ?? '', slot: err.equipSlot ?? trimmed });
      } else {
        setEquipError(translateApiError(err, t, { fallbackKey: 'inventory.errors.updateItem' }));
      }
    } finally {
      setEquipBusy(false);
    }
  }

  /**
   * One-tap swap (issue #1901 rework, review: devin-ai-integration + chatgpt-codex-connector
   * P2 on PR #1951): a single atomic PATCH — `displaceEquipped: true` tells the server to
   * unequip the slot-conflicting incumbent and equip THIS item in the same transaction. This
   * used to be two client-orchestrated requests (unequip incumbent, then retry the original
   * equip) with a real half-applied window: another writer could claim the slot between the
   * two requests, or the second request could simply fail — either way leaving the character
   * wearing neither item, and (because the second request went through `submitEquip`, which
   * silently returns without touching `equipBusy` when its slot argument is empty) the equip
   * controls could stay disabled forever with no error shown. One request removes both the
   * race and the swallowed-failure path entirely; there's no intermediate committed state to
   * roll back because the server never applies the unequip half without the equip half.
   *
   * Rework round 3 (review: devin-ai-integration): the button reads "Replace <incumbent>"
   * and the warning above it names `slotConflict.itemName`/`.slot` — that is the
   * confirmation the player is acting on, so the request below MUST target that exact
   * slot. It deliberately ignores the separate slot-text-input state, which stays open and
   * editable while this warning is shown — reading it here would let a player edit that box
   * after seeing the conflict and have "Replace X" silently displace whatever now occupies
   * the freshly typed slot instead of X. The plain equip button (`submitEquip`) is the path
   * for trying a different slot.
   *
   * Rework round (review: chatgpt-codex-connector P2): also sends `expectedConflictingItemId`
   * so the server rejects (with a FRESH 409) rather than silently displacing a DIFFERENT item
   * than the one confirmed, if another writer swapped who occupies the slot between the
   * original 409 and this request — e.g. unequipping the named incumbent and equipping a
   * third item into the same slot while this warning was on screen. On that fresh 409 the
   * catch below re-arms `slotConflict` with the new incumbent, same as `submitEquip`'s own
   * conflict handling, so the player re-confirms against current reality instead of the
   * request just failing opaquely or silently displacing the wrong item.
   */
  async function swapEquip() {
    if (!slotConflict) return;
    setEquipBusy(true);
    setEquipError(null);
    try {
      const updated = await api.patch<InventoryItem>(`${API}/inventory/${committed.id}`, {
        equipped: true,
        equipSlot: slotConflict.slot,
        displaceEquipped: true,
        expectedConflictingItemId: slotConflict.itemId,
      });
      setCommitted(updated);
      setSlotConflict(null);
      setEquipOpen(false);
      // Report BOTH halves of the atomic swap — see `displacedId`.
      onChanged({ updated, displacedId: slotConflict.itemId });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'INVENTORY_SLOT_CONFLICT' && err.conflictingItemId != null) {
        setSlotConflict({ itemId: err.conflictingItemId, itemName: err.conflictingItemName ?? '', slot: err.equipSlot ?? slotConflict.slot });
      } else {
        setEquipError(translateApiError(err, t, { fallbackKey: 'inventory.errors.updateItem' }));
      }
    } finally {
      setEquipBusy(false);
    }
  }

  /**
   * Issue #2097: the equipped action is now editable in place. Before this the server could
   * hold one (and, since #2097, derive one) but the web app could only DISPLAY it — the only
   * writers were the REST PATCH and the MCP tool, so in practice nobody ever authored or
   * corrected one. Saving here always flips the row's provenance to `manual` server-side, so
   * an edit is never regenerated over by a later equip.
   */
  const [actionOpen, setActionOpen] = useState(false);
  const [actionDraft, setActionDraft] = useState<CharacterAction | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // A party-stash item can never be equipped, so it can never carry an equipped action —
  // the server rejects one outright. Everything in this block keys off that.
  const isCharacterOwned = committed.ownerType === 'character' && committed.characterId != null;

  function openActionEditor() {
    setActionDraft(
      committed.equippedAction ?? { name: committed.name, kind: '', toHit: '', damage: '', targetAc: '', notes: '' },
    );
    setActionError(null);
    setActionOpen(true);
  }

  async function saveAction() {
    if (!actionDraft) return;
    const name = actionDraft.name.trim();
    if (!name) {
      setActionError(t('inventory.equip.actionNameRequired'));
      return;
    }
    setActionBusy(true);
    setActionError(null);
    try {
      // Review (chatgpt-codex-connector P1, Copilot): the stored `spec` is what the resolver
      // ROLLS — `toHit`/`damage` are only what it shows. Round-tripping the old spec after
      // editing those numbers displayed the correction and kept rolling the original, which
      // defeats the whole reason this editor exists. So the spec is dropped whenever a
      // combat-relevant field changed, and the server rebuilds one from the edited values
      // (`rebuildEditedActionSpec`); a prose-only edit keeps the existing spec, so an action
      // authored over MCP with saves or effects survives a typo fix in its name.
      const prior = committed.equippedAction;
      const combatFieldsChanged =
        !prior ||
        prior.toHit !== actionDraft.toHit ||
        prior.damage !== actionDraft.damage ||
        prior.targetAc !== actionDraft.targetAc;
      const updated = await api.patch<InventoryItem>(`${API}/inventory/${committed.id}`, {
        equippedAction: { ...actionDraft, name, spec: combatFieldsChanged ? undefined : actionDraft.spec },
      });
      setCommitted(updated);
      setActionOpen(false);
      onChanged();
    } catch (err) {
      setActionError(translateApiError(err, t, { fallbackKey: 'inventory.errors.updateItem' }));
    } finally {
      setActionBusy(false);
    }
  }

  async function removeAction() {
    setActionBusy(true);
    setActionError(null);
    try {
      const updated = await api.patch<InventoryItem>(`${API}/inventory/${committed.id}`, { equippedAction: null });
      setCommitted(updated);
      setActionOpen(false);
      onChanged();
    } catch (err) {
      setActionError(translateApiError(err, t, { fallbackKey: 'inventory.errors.updateItem' }));
    } finally {
      setActionBusy(false);
    }
  }

  async function unequip() {
    setEquipBusy(true);
    setEquipError(null);
    try {
      const updated = await api.patch<InventoryItem>(`${API}/inventory/${committed.id}`, { equipped: false });
      setCommitted(updated);
      onChanged({ updated });
    } catch (err) {
      setEquipError(translateApiError(err, t, { fallbackKey: 'inventory.errors.updateItem' }));
    } finally {
      setEquipBusy(false);
    }
  }

  async function patch(body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const updated = await api.patch<InventoryItem>(`${API}/inventory/${committed.id}`, body);
      setCommitted(updated);
      onChanged({ updated });
      return updated;
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'inventory.errors.updateItem' }));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function adjustQty(delta: number) {
    const updated = await patch({ qtyDelta: delta, idempotencyKey: newIdempotencyKey() });
    if (updated) {
      announce(t('inventory.qtyAnnouncement', { name: updated.name, qty: updated.qty }));
    }
  }

  async function remove() {
    setConfirmingDelete(false);
    setBusy(true);
    setError(null);
    try {
      await api.delete(`${API}/inventory/${committed.id}`);
      onChanged({ deletedId: committed.id });
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'inventory.errors.deleteItem' }));
    } finally {
      setBusy(false);
    }
  }

  async function compendiumAction(action: 'refresh' | 'overridden' | 'detached') {
    setBusy(true); setError(null);
    try {
      const updated = await api.post<InventoryItem>(`${API}/inventory/${committed.id}/compendium/${action}`);
      setCommitted(updated); onChanged({ updated });
    } catch (err) { setError(translateApiError(err, t, { fallbackKey: 'inventory.errors.updateItem' })); }
    finally { setBusy(false); }
  }

  function onMove(value: string) {
    if (value === 'party') {
      if (committed.ownerType !== 'party') void patch({ ownerType: 'party' });
      return;
    }
    const characterId = Number(value);
    if (Number.isFinite(characterId) && characterId !== committed.characterId) {
      void patch({ ownerType: 'character', characterId });
    }
  }

  const currentOwnerValue = committed.ownerType === 'party' ? 'party' : String(committed.characterId ?? '');
  const iconSlug = itemIconSlug(committed);
  const hasOverride = !!(committed.iconSlug && committed.iconSlug.trim());

  return (
    <li className="py-2 flex flex-wrap items-start gap-x-3 gap-y-2" {...entityTargetProps('item', committed.id)}>
      {editable ? (
        <>
          <button
            type="button"
            onClick={() => setPickingIcon(true)}
            disabled={busy}
            title={hasOverride ? t('inventory.iconTitleOverride', { name: getIcon(iconSlug)?.name ?? 'custom' }) : t('inventory.iconTitleAuto')}
            aria-label={t('inventory.iconAriaChange', { name: committed.name })}
            className="shrink-0 mt-0.5 text-[var(--color-accent)] hover:text-[var(--color-accent-700)] cf-print-hide"
          >
            <GameIcon slug={iconSlug} size={UI_ICON_SIZE.lg} title={committed.name} />
          </button>
          <span className="shrink-0 mt-0.5 text-[var(--color-accent)] cf-print-only">
            <GameIcon slug={iconSlug} size={UI_ICON_SIZE.lg} title={committed.name} />
          </span>
        </>
      ) : (
        <span className="shrink-0 mt-0.5 text-[var(--color-accent)]">
          <GameIcon slug={iconSlug} size={UI_ICON_SIZE.lg} title={committed.name} />
        </span>
      )}
      <div className="flex-1 min-w-0">
        <p className="text-sm font-semibold text-white truncate">
          {committed.name}
          {committed.qty !== 1 && <span className="text-secondary font-normal"> ×{committed.qty}</span>}
          {!editable && committed.weight > 0 && (
            <span className="text-secondary font-normal" data-testid="inventory-item-weight-display">
              {' '}
              · {t('inventory.fields.weight.display', { weight: formatNumber(committed.weight, { maximumFractionDigits: 2 }) })}
            </span>
          )}
        </p>
        {committed.notes && <Markdown className="!text-[12px] !text-secondary">{committed.notes}</Markdown>}
        {committed.compendiumState && (
          <div className="mt-1 text-[11px] text-secondary space-y-1" data-testid="compendium-inventory-source">
            <span className="tag tag-neutral">{t(`inventory.compendium.state.${committed.compendiumState}`)}</span>
            {committed.compendiumSnapshot && <>
              <span className="ms-1">{committed.compendiumSnapshot.source || committed.compendiumRef?.packSlug}{committed.compendiumSnapshot.license ? ` · ${committed.compendiumSnapshot.license}` : ''}</span>
              {/* The item's own stats — price, bulk, damage, AC — read straight off the
                  snapshot. Shown OPEN and formatted: they used to sit collapsed behind
                  "Item data" as a raw JSON string, which is the stat line a player needs
                  most while the item is equipped. */}
              {hasEntryFacts(committed.compendiumSnapshot.dataJson) && (
                <EntryFacts data={committed.compendiumSnapshot.dataJson} compact label={t('inventory.compendium.statsLabel')} />
              )}
              {committed.compendiumSnapshot.body && <details><summary>{t('inventory.compendium.sourceDetails')}</summary><Markdown className="!text-[12px]">{committed.compendiumSnapshot.body}</Markdown></details>}
              {committed.ruleEntryId != null && committed.compendiumState !== 'detached' && <a className="ms-1 underline" href={`/c/${committed.campaignId}/compendium/${committed.ruleEntryId}`}>{t('inventory.compendium.open')}</a>}
              {committed.compendiumSnapshot.sourceUrl && <a className="ms-1 underline" href={committed.compendiumSnapshot.sourceUrl} target="_blank" rel="noreferrer">{t('inventory.compendium.source')}</a>}
            </>}
          </div>
        )}
        {error && <p className="text-[12px] text-rose-400">{error}</p>}
        {weightError && <p className="text-[12px] text-rose-400" data-testid="inventory-item-weight-error">{weightError}</p>}

        {/* Equip/unequip (issue #1901) — party-stash items can never be equipped. */}
        {committed.ownerType === 'character' && (
          <div className="mt-1.5 space-y-1" data-testid="inventory-equip">
            {committed.equipped ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="tag tag-accent text-[11px]" data-testid="inventory-equipped-badge">
                  {committed.equipSlot
                    ? t('inventory.equip.equippedInSlot', { slot: committed.equipSlot })
                    : t('inventory.equip.badge')}
                </span>
                {editable && (
                  <Btn
                    density="xs"
                    ghost
                    className="!px-2 text-xs cf-print-hide"
                    disabled={equipBusy}
                    onClick={() => void unequip()}
                    aria-label={t('inventory.equip.unequipAria', { name: committed.name })}
                    data-testid="inventory-unequip-btn"
                  >
                    {t('inventory.equip.unequipButton')}
                  </Btn>
                )}
              </div>
            ) : (
              editable && (
                <>
                  {!equipOpen ? (
                    <Btn
                      density="xs"
                      ghost
                      type="button"
                      className="!px-2 text-xs cf-print-hide"
                      onClick={() => setEquipOpen(true)}
                      aria-label={t('inventory.equip.equipAria', { name: committed.name })}
                      data-testid="inventory-equip-btn"
                    >
                      {t('inventory.equip.equipButton')}
                    </Btn>
                  ) : (
                    <form
                      className="flex flex-wrap items-center gap-1.5"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitEquip(slotDraft);
                      }}
                    >
                      <input
                        type="text"
                        className="input text-xs"
                        style={{ minHeight: 32, maxWidth: 180 }}
                        list={`inventory-slot-suggestions-${committed.id}`}
                        value={slotDraft}
                        onChange={(e) => setSlotDraft(e.target.value)}
                        placeholder={t('inventory.equip.slotPlaceholder')}
                        aria-label={t('inventory.equip.slotLabel')}
                        autoFocus
                        disabled={equipBusy}
                      />
                      <datalist id={`inventory-slot-suggestions-${committed.id}`}>
                        {slotSuggestions.map((slot) => (
                          <option key={slot} value={slot} />
                        ))}
                      </datalist>
                      <Btn density="xs" type="submit" className="text-xs" disabled={equipBusy}>
                        {t('inventory.equip.equipButton')}
                      </Btn>
                      <Btn
                        density="xs"
                        ghost
                        type="button"
                        className="text-xs"
                        disabled={equipBusy}
                        onClick={() => {
                          setEquipOpen(false);
                          setEquipError(null);
                          setSlotConflict(null);
                        }}
                      >
                        {t('common.cancel')}
                      </Btn>
                    </form>
                  )}
                </>
              )
            )}
            {/* Issue #1901 review (devin-ai-integration): an authored equippedAction only
                contributes to the merged usable-action list while the item is EQUIPPED
                (ActionResolverService.equippedItemActionRows filters on equipped=true) — this
                line must not claim a stowed item grants a combat action it doesn't currently
                offer. */}
            {committed.equipped && committed.equippedAction && (
              <p className="text-[11px] text-secondary flex flex-wrap items-center gap-1.5" data-testid="inventory-grants-action">
                <span>{t('inventory.equip.grantsAction', { name: committed.equippedAction.name })}</span>
                {/* Issue #2097: say plainly that the server built this one, so nobody mistakes
                    an assumed proficiency bonus for a number a person checked. */}
                {committed.equippedActionSource === 'derived' && (
                  <span className="tag text-[10px]" title={t('inventory.equip.derivedHelp')} data-testid="inventory-action-derived-badge">
                    {t('inventory.equip.derivedBadge')}
                  </span>
                )}
              </p>
            )}
            {/* The editor is gated on `editable` like every other write control here, and on
                the server having actually sent the field: a reader who is neither DM nor the
                owning player gets `equippedAction: null` (fail-closed redaction), and must
                not be offered an editor that would write one. */}
            {/* Review (chatgpt-codex-connector P2): also gated on a CHARACTER owner. On the
                campaign Inventory page `canEditItem` makes every party-stash row editable, so
                without this the Add-action button appeared on the whole stash section — where
                saving it can only ever 400 (`Only character-owned items may carry an equipped
                action`). An affordance that cannot succeed is worse than none. */}
            {editable && isCharacterOwned && !actionOpen && (
              <Btn
                density="xs"
                ghost
                className="text-xs self-start cf-print-hide"
                disabled={actionBusy}
                onClick={openActionEditor}
                aria-label={t(committed.equippedAction ? 'inventory.equip.editActionAria' : 'inventory.equip.addActionAria', { name: committed.name })}
                data-testid="inventory-edit-action-btn"
              >
                {t(committed.equippedAction ? 'inventory.equip.editAction' : 'inventory.equip.addAction')}
              </Btn>
            )}
            {editable && isCharacterOwned && actionOpen && actionDraft && (
              <form
                className="space-y-1.5 rounded border border-subtle p-2"
                data-testid="inventory-action-editor"
                onSubmit={(e: FormEvent) => {
                  e.preventDefault();
                  void saveAction();
                }}
              >
                <div className="flex flex-wrap gap-1.5">
                  <TextInput
                    density="xs"
                    className="text-xs"
                    value={actionDraft.name}
                    placeholder={t('inventory.equip.actionName')}
                    aria-label={t('inventory.equip.actionName')}
                    disabled={actionBusy}
                    onChange={(e) => setActionDraft({ ...actionDraft, name: e.target.value })}
                    data-testid="inventory-action-name"
                  />
                  <TextInput
                    density="xs"
                    className="text-xs"
                    value={actionDraft.kind}
                    placeholder={t('inventory.equip.actionKindPlaceholder')}
                    aria-label={t('inventory.equip.actionKind')}
                    disabled={actionBusy}
                    onChange={(e) => setActionDraft({ ...actionDraft, kind: e.target.value })}
                    data-testid="inventory-action-kind"
                  />
                  <TextInput
                    density="xs"
                    className="text-xs"
                    value={actionDraft.toHit}
                    placeholder={t('inventory.equip.actionToHitPlaceholder')}
                    aria-label={t('inventory.equip.actionToHit')}
                    disabled={actionBusy}
                    onChange={(e) => setActionDraft({ ...actionDraft, toHit: e.target.value })}
                    data-testid="inventory-action-tohit"
                  />
                  <TextInput
                    density="xs"
                    className="text-xs"
                    value={actionDraft.damage}
                    placeholder={t('inventory.equip.actionDamagePlaceholder')}
                    aria-label={t('inventory.equip.actionDamage')}
                    disabled={actionBusy}
                    onChange={(e) => setActionDraft({ ...actionDraft, damage: e.target.value })}
                    data-testid="inventory-action-damage"
                  />
                </div>
                <TextInput
                  density="xs"
                  className="text-xs w-full"
                  value={actionDraft.notes}
                  placeholder={t('inventory.equip.actionNotes')}
                  aria-label={t('inventory.equip.actionNotes')}
                  disabled={actionBusy}
                  onChange={(e) => setActionDraft({ ...actionDraft, notes: e.target.value })}
                  data-testid="inventory-action-notes"
                />
                <div className="flex flex-wrap items-center gap-1.5">
                  <Btn density="xs" type="submit" className="text-xs" disabled={actionBusy} data-testid="inventory-action-save-btn">
                    {actionBusy ? t('inventory.equip.savingAction') : t('inventory.equip.saveAction')}
                  </Btn>
                  <Btn
                    density="xs"
                    ghost
                    className="text-xs"
                    type="button"
                    disabled={actionBusy}
                    onClick={() => {
                      setActionOpen(false);
                      setActionError(null);
                    }}
                  >
                    {t('common.cancel')}
                  </Btn>
                  {/* Issue #2097: a derived action is COMPUTED, so there is nothing to
                      remove — clearing only discards a manual edit and hands the item back to
                      its derivation. The way to stop granting an action is to unequip. */}
                  {committed.equippedActionSource === 'manual' && (
                    <Btn
                      density="xs"
                      ghost
                      className="text-xs text-rose-400"
                      type="button"
                      disabled={actionBusy}
                      onClick={() => void removeAction()}
                      data-testid="inventory-action-remove-btn"
                    >
                      {t('inventory.equip.removeAction')}
                    </Btn>
                  )}
                </div>
                {actionError && <p className="text-[12px] text-rose-400">{actionError}</p>}
              </form>
            )}
            {slotConflict && (
              <div className="text-[11px] text-amber-400 flex flex-wrap items-center gap-2" data-testid="inventory-slot-conflict">
                <span>{t('inventory.equip.conflictBody', { incumbent: slotConflict.itemName, slot: slotConflict.slot })}</span>
                {editable && (
                  <Btn density="xs" className="text-xs" disabled={equipBusy} onClick={() => void swapEquip()} data-testid="inventory-slot-swap-btn">
                    {equipBusy ? t('inventory.equip.swapping') : t('inventory.equip.swapButton', { incumbent: slotConflict.itemName })}
                  </Btn>
                )}
              </div>
            )}
            {equipError && <p className="text-[12px] text-rose-400">{equipError}</p>}
          </div>
        )}
      </div>
      {editable && (
        <div className="flex flex-wrap items-center gap-1.5 shrink-0 w-full lg:w-auto lg:ms-auto justify-end cf-print-hide">
          <label className="flex items-center gap-1 text-[11px] text-secondary">
            {t('inventory.fields.weight.shortLabel')}
            <TextInput
              type="text"
              inputMode="decimal"
              density="xs"
              className="text-xs"
              style={{ width: 56 }}
              value={weightDraft}
              disabled={busy}
              aria-label={t('inventory.fields.weight.ariaEdit', { name: committed.name })}
              onChange={(e) => setWeightDraft(e.target.value)}
              onBlur={() => void commitWeight()}
              data-testid="inventory-item-weight-input"
            />
          </label>
          <Btn density="xs"
            ghost
            className="!px-2 text-xs"
            disabled={busy || committed.qty <= 0}
            onClick={() => void adjustQty(-1)}
            aria-label={t('inventory.decreaseQtyAria', { name: committed.name })}
          >
            −
          </Btn>
          <Btn density="xs"
            ghost
            className="!px-2 text-xs"
            disabled={busy}
            onClick={() => void adjustQty(1)}
            aria-label={t('inventory.increaseQtyAria', { name: committed.name })}
          >
            +
          </Btn>
          <select
            className="cf-select text-xs cf-density-xs"
            style={{ width: 'auto', maxWidth: '12rem' }}
            value={currentOwnerValue}
            disabled={busy}
            onChange={(e) => onMove(e.target.value)}
            aria-label={t('inventory.moveAria', { name: committed.name })}
          >
            <option value="party">{t('inventory.partyStash')}</option>
            {writableOwners.map((c) => (
              <option key={c.id} value={String(c.id)}>
                {c.name}
              </option>
            ))}
            {committed.ownerType === 'character' && committed.characterId != null && !writableOwners.some((c) => c.id === committed.characterId) && (
              <option value={String(committed.characterId)}>{t('inventory.currentOwner')}</option>
            )}
          </select>
          <Btn density="xs"
            ghost
            danger
            className="!px-2 text-xs"
            disabled={busy}
            onClick={() => setConfirmingDelete(true)}
            aria-label={t('inventory.deleteAria', { name: committed.name })}
          >
            <UIIcon name="close" size="xs" />
          </Btn>
          {committed.compendiumState && committed.compendiumState !== 'detached' && <>
            {committed.compendiumState === 'linked_updated' && <Btn density="xs" ghost className="!px-2 text-xs" disabled={busy} onClick={() => void compendiumAction('refresh')}>{t('inventory.compendium.refresh')}</Btn>}
            <Btn density="xs" ghost className="!px-2 text-xs" disabled={busy} onClick={() => void compendiumAction('overridden')}>{t('inventory.compendium.keepLocal')}</Btn>
            <Btn density="xs" ghost className="!px-2 text-xs" disabled={busy} onClick={() => void compendiumAction('detached')}>{t('inventory.compendium.detach')}</Btn>
          </>}
        </div>
      )}
      {confirmingDelete && (
        <ConfirmDialog
          title={t('inventory.deleteConfirmTitle', { defaultValue: 'Delete item?' })}
          body={
            <div className="space-y-2 text-sm">
              <p>
                {t('inventory.deleteConfirmBody', {
                  defaultValue:
                    'This will move {{name}} (×{{qty}}) to the Trash. It can be restored from there until it is purged.',
                  name: committed.name,
                  qty: committed.qty,
                  owner:
                    committed.ownerType === 'party'
                      ? t('inventory.partyStash')
                      : characters.find((c) => c.id === committed.characterId)?.name ?? t('inventory.currentOwner'),
                })}
              </p>
              <p className="text-slate-400">
                {t('inventory.deleteConfirmConsequence', {
                  defaultValue: 'Owner: {{owner}}',
                  owner:
                    committed.ownerType === 'party'
                      ? t('inventory.partyStash')
                      : characters.find((c) => c.id === committed.characterId)?.name ?? t('inventory.currentOwner'),
                })}
              </p>
            </div>
          }
          confirmLabel={t('common.delete', { defaultValue: 'Delete' })}
          pendingLabel={t('common.deleting', { defaultValue: 'Deleting…' })}
          cancelLabel={t('common.cancel', { defaultValue: 'Cancel' })}
          busy={busy}
          onConfirm={() => void remove()}
          onCancel={() => setConfirmingDelete(false)}
        />
      )}

      {pickingIcon && (
        <IconPicker
          value={committed.iconSlug ?? ''}
          autoSlug={defaultItemIconSlug(committed.name)}
          onSelect={(slug) => {
            setPickingIcon(false);
            if ((committed.iconSlug ?? '') !== slug) void patch({ iconSlug: slug });
          }}
          onClose={() => setPickingIcon(false)}
        />
      )}
    </li>
  );
}

export function AddItemForm({
  campaignId,
  owners,
  defaultOwner = 'party',
  onCancel,
  onCreated,
}: {
  campaignId: number;
  owners: Character[];
  /** Initial owner select value — 'party' or a character id string. */
  defaultOwner?: string;
  onCancel: () => void;
  onCreated: (change?: InventoryItemChange) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [qty, setQty] = useState('1');
  const [owner, setOwner] = useState(defaultOwner);
  const [notes, setNotes] = useState('');
  const [iconSlug, setIconSlug] = useState('');
  const [weight, setWeight] = useState('');
  const [pickingIcon, setPickingIcon] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [qtyError, setQtyError] = useState<string | null>(null);
  const [weightError, setWeightError] = useState<string | null>(null);
  const formatLocale = useFormattingLocale();
  const qtyHelp = t('inventory.quantityHelp', {
    min: formatNumber(ITEM_QTY_MIN),
    max: formatNumber(ITEM_QTY_MAX),
    step: ITEM_QTY_STEP,
  });

  const previewSlug = itemIconSlug({ name, iconSlug });

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    const qtyParsed = parseLocalizedInteger(qty, formatLocale, {
      min: ITEM_QTY_MIN,
      max: ITEM_QTY_MAX,
    });
    if (!qtyParsed.ok) {
      setQtyError(qtyParsed.error);
      return;
    }
    setQtyError(null);
    // Weight is optional at creation — an empty field means "not set yet" (0), not an error.
    let weightValue = 0;
    if (weight.trim() !== '') {
      const weightParsed = parseLocalizedNumber(weight, formatLocale);
      if (!weightParsed.ok) {
        setWeightError(weightParsed.error);
        return;
      }
      if (weightParsed.value < 0 || weightParsed.value > 10_000) {
        setWeightError(t('inventory.fields.weight.rangeError'));
        return;
      }
      weightValue = weightParsed.value;
    }
    setWeightError(null);
    setSaving(true);
    setError(null);
    try {
      const body: Record<string, unknown> = {
        name: name.trim(),
        qty: qtyParsed.value,
        notes: notes.trim(),
        iconSlug,
        weight: weightValue,
      };
      if (owner !== 'party') {
        body.ownerType = 'character';
        body.characterId = Number(owner);
      }
      const created = await api.post<InventoryItem>(`${API}/campaigns/${campaignId}/inventory`, body);
      onCreated(created && typeof created.id === 'number' ? { created } : undefined);
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'inventory.errors.addItem' }));
    } finally {
      setSaving(false);
    }
  }

  const [showCompendiumPicker, setShowCompendiumPicker] = useState(false);

  return (
    <Card className="space-y-3" data-testid="inventory-add-item">
      <div className="flex items-center justify-between">
        <h2 className="font-bold text-white text-sm">{t('inventory.addItemTitle')}</h2>
        <Btn
          density="xs"
          ghost
          type="button"
          className="text-xs text-[var(--color-accent)] hover:underline"
          onClick={() => setShowCompendiumPicker(true)}
        >
          {t('inventory.fromCompendium')}
        </Btn>
      </div>
      {error && <p role="alert" className="text-sm text-rose-400">{error}</p>}
      <form onSubmit={submit} className="space-y-3">
        <div className="grid grid-cols-[1fr_7.5rem] gap-3 items-start">
          <Field
            idPrefix={INVENTORY_ADD_PREFIX}
            name={INVENTORY_FIELD.name}
            label={t('inventory.fields.name.label')}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
            required
            help={t('inventory.fields.name.help')}
            placeholder={t('inventory.fields.name.placeholder')}
          />
          <Field
            idPrefix={INVENTORY_ADD_PREFIX}
            name={INVENTORY_FIELD.qty}
            label={t('inventory.quantity')}
            type="text"
            inputMode="numeric"
            min={ITEM_QTY_MIN}
            max={ITEM_QTY_MAX}
            step={ITEM_QTY_STEP}
            value={qty}
            error={qtyError}
            help={qtyHelp}
            onChange={(e) => {
              setQty(e.target.value);
              setQtyError(null);
            }}
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field
            idPrefix={INVENTORY_ADD_PREFIX}
            name={INVENTORY_FIELD.weight}
            label={t('inventory.fields.weight.label')}
            type="text"
            inputMode="decimal"
            value={weight}
            error={weightError}
            help={t('inventory.fields.weight.help')}
            placeholder="0"
            optional
            onChange={(e) => {
              setWeight(e.target.value);
              setWeightError(null);
            }}
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field
            idPrefix={INVENTORY_ADD_PREFIX}
            name={INVENTORY_FIELD.owner}
            as="select"
            label={t('inventory.fields.owner.label')}
            value={owner}
            onChange={(e) => setOwner(e.target.value)}
            help={t('inventory.fields.owner.help')}
          >
            <option value="party">{t('inventory.partyStash')}</option>
            {owners.map((c) => (
              <option key={c.id} value={String(c.id)}>
                {c.name}
              </option>
            ))}
          </Field>
          <Field
            idPrefix={INVENTORY_ADD_PREFIX}
            name={INVENTORY_FIELD.notes}
            label={t('inventory.fields.notes.label')}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            help={t('inventory.fields.notes.help')}
            placeholder={t('inventory.notesPlaceholder')}
            optional
          />
        </div>
        <div className="flex items-center gap-3">
          <span className="inline-flex h-10 w-10 items-center justify-center rounded-md text-[var(--color-accent)] shrink-0" style={{ background: 'var(--color-neutral-800)' }}>
            <GameIcon slug={previewSlug} size={UI_ICON_SIZE.lg} title={getIcon(previewSlug)?.name} />
          </span>
          <Btn density="xs" ghost type="button" className="text-xs" onClick={() => setPickingIcon(true)}>
            {iconSlug ? t('inventory.changeIcon') : t('inventory.chooseIcon')}
          </Btn>
          {iconSlug && (
            <Btn density="xs" ghost type="button" className="text-xs" onClick={() => setIconSlug('')}>
              {t('inventory.autoIcon')}
            </Btn>
          )}
          {!iconSlug && <span className="text-[11px] text-secondary">{t('inventory.autoFromName')}</span>}
        </div>
        <div className="flex gap-2 justify-end">
          <Btn ghost type="button" onClick={onCancel} disabled={saving}>
            {t('common.cancel')}
          </Btn>
          <Btn type="submit" disabled={saving || !name.trim()}>
            {saving ? t('inventory.adding') : t('inventory.add')}
          </Btn>
        </div>
      </form>
      {pickingIcon && (
        <IconPicker
          value={iconSlug}
          autoSlug={defaultItemIconSlug(name)}
          onSelect={(slug) => {
            setIconSlug(slug);
            setPickingIcon(false);
          }}
          onClose={() => setPickingIcon(false)}
        />
      )}
      {showCompendiumPicker && (
        <CompendiumItemPickerModal
          campaignId={campaignId}
          owners={owners}
          defaultOwner={owner}
          onClose={() => setShowCompendiumPicker(false)}
          onCreated={(change) => {
            setShowCompendiumPicker(false);
            onCreated(change);
          }}
        />
      )}
    </Card>
  );
}

export function CompendiumItemPickerModal({
  campaignId,
  owners,
  defaultOwner = 'party',
  onClose,
  onCreated,
}: {
  campaignId: number;
  owners: Character[];
  defaultOwner?: string;
  onClose: () => void;
  onCreated: (change?: InventoryItemChange) => void;
}) {
  const { t } = useTranslation();
  const dialogRef = useDialog({ onClose });
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<RuleEntry[]>([]);
  const [selectedEntry, setSelectedEntry] = useState<RuleEntry | null>(null);
  const [owner, setOwner] = useState(defaultOwner);
  const [qty, setQty] = useState('1');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [duplicatePrompt, setDuplicatePrompt] = useState(false);

  const fetchGen = useRef(0);

  const search = useCallback(
    async (q: string) => {
      const gen = ++fetchGen.current;
      setLoading(true);
      setError(null);
      try {
        const res = await api.get<{ items: RuleEntry[] }>(
          `${API}/rules/search?campaignId=${campaignId}&type=item&q=${encodeURIComponent(q)}`,
        );
        if (gen !== fetchGen.current) return;
        setItems(res.items ?? []);
      } catch (err) {
        if (gen !== fetchGen.current) return;
        setError(translateApiError(err, t, { fallbackKey: 'inventory.errors.load' }));
      } finally {
        if (gen === fetchGen.current) {
          setLoading(false);
        }
      }
    },
    [campaignId, t],
  );

  useEffect(() => {
    let cancelled = false;
    const handle = setTimeout(() => {
      if (!cancelled) void search(query);
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [query, search]);

  async function acquire(duplicateMode: 'confirm' | 'increment' | 'separate' = 'confirm') {
    if (!selectedEntry) return;
    setSubmitting(true);
    setError(null);
    try {
      const ownerType = owner === 'party' ? 'party' : 'character';
      const characterId = owner === 'party' ? null : Number(owner);
      const qtyParsed = Math.max(1, Number(qty) || 1);
      const created = await api.post<InventoryItem>(`${API}/campaigns/${campaignId}/inventory/from-compendium`, {
        ruleEntryId: selectedEntry.id,
        ownerType,
        characterId,
        qty: qtyParsed,
        notes: notes.trim(),
        duplicateMode,
      });
      onCreated(created && typeof created.id === 'number' ? { created } : undefined);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'INVENTORY_COMPENDIUM_DUPLICATE') {
        setDuplicatePrompt(true);
      } else {
        setError(translateApiError(err, t, { fallbackKey: 'inventory.errors.addItem' }));
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="compendium-picker-title"
      ref={dialogRef}
    >
      {/* HEIGHT CONTRACT — the Add button must always be on screen.
          This card is `max-h-[85vh] overflow-hidden`, so anything that does not fit is
          clipped with no way to scroll to it. Exactly two children may absorb that
          pressure: the results list and the selected-entry block, both `flex-1 min-h-0`
          with their own `overflow-y-auto`. Everything else — title, search, footer — is
          `shrink-0` so it keeps its height no matter what.

          It previously capped only the STATS preview (22vh) and left the rest of the
          selected-entry block unbounded, while the results list held a `min-h-[200px]`
          floor it could not shrink past. On an 800px viewport with a fully-specified
          weapon that came to 767px of content in a 680px card: the owner/quantity/notes
          fields ran 36px past the edge and the footer — Cancel and Add — sat 105px below
          it, entirely clipped. Adding an item from the compendium was impossible.

          So: if you add a row here, give it `shrink-0`, or make it another `flex-1
          min-h-0` scroller. Do not give a fixed `min-h` to anything that is meant to
          yield. */}
      <Card
        className="w-full max-w-xl max-h-[85vh] flex flex-col space-y-4 overflow-hidden"
        data-testid="compendium-item-picker-modal"
      >
        <div className="shrink-0 flex items-center justify-between pb-2 border-b border-[var(--color-neutral-800)]">
          <h2 id="compendium-picker-title" className="font-bold text-white text-base flex items-center gap-2">
            <GameIcon slug="backpack" size={UI_ICON_SIZE.sm} />
            {t('inventory.fromCompendiumTitle')}
          </h2>
          <Btn density="xs" ghost onClick={onClose} aria-label={t('common.cancel')}>
            <UIIcon name="close" size="xs" />
          </Btn>
        </div>

        {error && <p role="alert" className="text-sm text-rose-400">{error}</p>}

        <div className="shrink-0 space-y-3">
          <TextInput
            type="text"
            value={query}
            // The answer that is awaited is about this item and this owner, so neither changes meanwhile.
            disabled={submitting}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedEntry(null);
              setDuplicatePrompt(false);
            }}
            placeholder={t('inventory.searchCompendiumPlaceholder')}
            autoFocus
          />
        </div>

        {/* The floor keeps the list from collapsing to a sliver WHILE BROWSING, when it is
            the only thing on screen worth reading. Once an entry is selected it drops to
            zero: the form and the Add button below are what the viewer is now working
            with, and a floor here is a floor that pushes them off a short viewport. At
            375x420 the fixed 120px floor plus a wrapped footer still overflowed. */}
        <div
          className={`flex-1 overflow-y-auto space-y-2 pe-1 ${selectedEntry ? 'min-h-0' : 'min-h-[120px]'}`}
          style={{ borderColor: 'var(--color-neutral-800)' }}
        >
          {loading ? (
            <Skeleton lines={4} />
          ) : items.length === 0 ? (
            <p className="text-sm text-secondary py-8 text-center">{t('inventory.noCompendiumItems')}</p>
          ) : (
            <ul className="divide-y divide-[var(--color-neutral-800)]">
              {items.map((entry) => {
                const icon = ruleEntryIconSlug(entry);
                const isSelected = selectedEntry?.id === entry.id;
                return (
                  <li key={entry.id} className="py-2">
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => {
                        setSelectedEntry(entry);
                        setDuplicatePrompt(false);
                      }}
                      className={`w-full text-start p-2 rounded-md transition-colors flex items-center gap-3 ${
                        isSelected
                          ? 'bg-[var(--color-neutral-800)] border border-[var(--color-accent)]'
                          : 'hover:bg-[var(--color-neutral-800)]'
                      }`}
                    >
                      <span className="shrink-0 text-[var(--color-accent)]">
                        <GameIcon slug={icon} size={UI_ICON_SIZE.md} title={entry.name} />
                      </span>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-semibold text-white truncate">{entry.name}</p>
                        {entry.summary && <p className="text-xs text-secondary truncate">{entry.summary}</p>}
                      </div>
                      {isSelected ? (
                        <span className="text-xs font-semibold text-[var(--color-accent)]">{t('inventory.selectItem')} ✓</span>
                      ) : (
                        // Looks like a button, but the whole row is the button: one cannot hold another.
                        <span className="cf-btn cf-density-xs cf-btn-ghost text-xs">
                          {t('common.select', { defaultValue: 'Select' })}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {selectedEntry && (
          <div className="flex-1 min-h-0 overflow-y-auto pt-3 border-t border-[var(--color-neutral-800)] space-y-3">
            {/* Stats for the highlighted row, so the choice is made on damage/price/bulk
                rather than on the name alone.

                No height cap of its own any more: the whole selected-entry block above is
                the scroll region (`flex-1 min-h-0 overflow-y-auto`), so a long fact list
                scrolls WITH the owner/quantity/notes fields instead of against them. The
                previous shape capped only this preview at 22vh and left the rest of the
                block unbounded, which is how the footer still got pushed out — see the
                container comment on the Card. */}
            {hasEntryFacts(selectedEntry.dataJson) && (
              <div data-testid="compendium-picker-stats">
                <EntryFacts data={selectedEntry.dataJson} compact label={t('inventory.compendium.statsLabel')} />
              </div>
            )}
            {duplicatePrompt ? (
              <div className="p-3 rounded bg-[var(--color-neutral-800)] space-y-2">
                <p className="text-xs font-semibold text-amber-400">{t('inventory.duplicateConfirmTitle')}</p>
                <p className="text-xs text-secondary">{t('inventory.duplicateConfirmBody')}</p>
                <div className="flex gap-2 pt-1">
                  <Btn density="xs" type="button" disabled={submitting} onClick={() => void acquire('increment')}>
                    {t('inventory.incrementQty')}
                  </Btn>
                  <Btn density="xs" ghost type="button" disabled={submitting} onClick={() => void acquire('separate')}>
                    {t('inventory.addSeparate')}
                  </Btn>
                </div>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <Field
                    idPrefix="compendium-picker"
                    name="owner"
                    as="select"
                    label={t('inventory.fields.owner.label')}
                    value={owner}
                    disabled={submitting}
                    onChange={(e) => setOwner(e.target.value)}
                  >
                    <option value="party">{t('inventory.partyStash')}</option>
                    {owners.map((c) => (
                      <option key={c.id} value={String(c.id)}>
                        {c.name}
                      </option>
                    ))}
                  </Field>
                  <Field
                    idPrefix="compendium-picker"
                    name="qty"
                    label={t('inventory.quantity')}
                    type="text"
                    inputMode="numeric"
                    value={qty}
                    onChange={(e) => setQty(e.target.value)}
                  />
                </div>
                <Field
                  idPrefix="compendium-picker"
                  name="notes"
                  label={t('inventory.fields.notes.label')}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder={t('inventory.notesPlaceholder')}
                  optional
                />
              </>
            )}
          </div>
        )}

        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--color-neutral-800)]">
          <a
            href={`/c/${campaignId}/compendium?type=item`}
            className="text-xs text-[var(--color-accent)] hover:underline"
            target="_blank"
            rel="noreferrer"
          >
            {t('inventory.browseCompendiumLink')}
          </a>
          <div className="flex gap-2">
            <Btn ghost type="button" onClick={onClose} disabled={submitting}>
              {t('common.cancel')}
            </Btn>
            {selectedEntry && !duplicatePrompt && (
              <Btn type="button" disabled={submitting} onClick={() => void acquire('confirm')}>
                {submitting ? t('inventory.adding') : t('inventory.addFromCompendium')}
              </Btn>
            )}
          </div>
        </div>
      </Card>
    </div>
  );
}
