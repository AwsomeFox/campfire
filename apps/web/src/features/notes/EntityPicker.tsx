/**
 * EntityPicker — a two-step "attach to…" control for note quick-capture (issue #65).
 * Pick an entity type (quest/npc/location/session/character), then a specific entity
 * from that type's list. Emits the chosen {entityType, entityId} up to the parent, or
 * null when no specific entity is selected. Extracted from the InboxPage resolve flow so
 * both the dashboard NotesQuickRail and MyNotesPage quick-capture share one implementation.
 *
 * `resetKey` — change it (e.g. after a successful save) to clear the picker back to
 * "No entity" without the parent needing to reach into internal state.
 *
 * `initial` — seed an existing anchor when editing a note (issue #784). Prefer remounting
 * with a stable `key` when entering edit so the initializer picks up the tip.
 */
import { useEffect, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { Note } from '@campfire/schema';
import { api, API } from '../../lib/api';

export type EntityTypeValue = Exclude<Note['entityType'], null>;
export type EntityLink = { entityType: EntityTypeValue; entityId: number };

/** Entity types quick-capture can attach to (campaign excluded — nothing anchors "to the campaign" here). */
const ATTACHABLE: { value: EntityTypeValue; listPath: string }[] = [
  { value: 'quest', listPath: 'quests' },
  { value: 'npc', listPath: 'npcs' },
  { value: 'faction', listPath: 'factions' },
  { value: 'location', listPath: 'locations' },
  { value: 'session', listPath: 'sessions' },
  { value: 'character', listPath: 'characters' },
  { value: 'encounter', listPath: 'encounters' },
];

function optionLabel(type: EntityTypeValue, row: Record<string, unknown>, t: TFunction): string {
  if (type === 'session') {
    const title = typeof row.title === 'string' && row.title ? ` — ${row.title}` : '';
    return `${t('notes.picker.sessionName', { number: String(row.number ?? row.id) })}${title}`;
  }
  const name = row.title ?? row.name;
  return typeof name === 'string' && name ? name : `#${String(row.id)}`;
}

export function EntityPicker({
  campaignId,
  onChange,
  disabled,
  resetKey,
  initial = null,
}: {
  campaignId: number;
  onChange: (link: EntityLink | null) => void;
  disabled?: boolean;
  resetKey?: unknown;
  /** Existing anchor to seed (My Notes edit). Cleared/re-seeded when resetKey changes. */
  initial?: EntityLink | null;
}) {
  const { t } = useTranslation();
  const [type, setType] = useState<EntityTypeValue | ''>(() => initial?.entityType ?? '');
  const [id, setId] = useState<number | ''>(() => initial?.entityId ?? '');
  const [options, setOptions] = useState<Record<string, unknown>[]>([]);
  const [optionsLoading, setOptionsLoading] = useState(false);

  // Parent-driven reset (compose save). Edit mode remounts via `key` so the
  // useState initializer picks up a new `initial` — do NOT re-seed whenever
  // `initial` identity changes, or a half-chosen type would be wiped mid-edit.
  useEffect(() => {
    setType(initial?.entityType ?? '');
    setId(initial?.entityId ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- seed only on resetKey
  }, [resetKey]);

  // Load the option list whenever the chosen type changes. Does NOT clear `id` —
  // the type <select> onChange owns that, so an edit-mode seed survives options load.
  useEffect(() => {
    setOptions([]);
    if (!type) return;
    const meta = ATTACHABLE.find((l) => l.value === type);
    if (!meta) return;
    let cancelled = false;
    setOptionsLoading(true);
    api
      .get<Record<string, unknown>[]>(`${API}/campaigns/${campaignId}/${meta.listPath}`)
      .then((rows) => {
        if (cancelled) return;
        setOptions(rows);
      })
      .catch(() => {
        if (!cancelled) setOptions([]);
      })
      .finally(() => {
        if (!cancelled) setOptionsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [type, campaignId]);

  // A link only exists once BOTH a type and a specific id are chosen.
  function emit(nextType: EntityTypeValue | '', nextId: number | '') {
    onChange(nextType && nextId !== '' ? { entityType: nextType, entityId: nextId } : null);
  }

  return (
    <div className="flex gap-2 flex-wrap w-full">
      <select
        className="cf-select text-xs cf-density-xs"
        aria-label={t('notes.picker.type')}
        value={type}
        disabled={disabled}
        onChange={(e) => {
          const next = e.target.value as EntityTypeValue | '';
          setType(next);
          setId('');
          emit(next, '');
        }}
      >
        <option value="">{t('notes.picker.none')}</option>
        {ATTACHABLE.map((l) => (
          <option key={l.value} value={l.value}>
            {t(`notes.picker.${l.value}`)}
          </option>
        ))}
      </select>
      {type && (
        <select
          className="cf-select text-xs flex-1 min-w-0 cf-density-xs"
          aria-label={t('notes.picker.entity')}
          value={id}
          disabled={disabled || optionsLoading}
          onChange={(e) => {
            const next = e.target.value === '' ? '' : Number(e.target.value);
            setId(next);
            emit(type, next);
          }}
        >
          <option value="">{t(optionsLoading ? 'notes.picker.loading' : options.length === 0 ? 'notes.picker.empty' : 'notes.picker.choose')}</option>
          {options.map((row) => (
            <option key={Number(row.id)} value={Number(row.id)}>
              {optionLabel(type, row, t)}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}
