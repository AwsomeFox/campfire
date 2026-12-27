/**
 * How a proposal reads: its title, and what is new or what changes. The same on the Proposals page and on
 * the card where a DM answers a turn of the AI (#2484).
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { proposalChanges, type Proposal, type ProposalChange } from '@campfire/schema';
import { GameIcon } from '../../components/GameIcon';
import { ApiError, translateApiError } from '../../lib/api';
import { ENTITY_ICON, UI_ICON_SIZE } from '../../lib/uiIcons';

type EntityType = Proposal['entityType'];

const entityIcon: Partial<Record<EntityType, string>> = {
  quest: ENTITY_ICON.quest,
  npc: ENTITY_ICON.npc,
  faction: ENTITY_ICON.faction,
  location: ENTITY_ICON.location,
  character: ENTITY_ICON.character,
  session: ENTITY_ICON.session,
  encounter: ENTITY_ICON.encounter,
  campaign: ENTITY_ICON.campaign,
};

/** `entityIcon` slug lookup with a fallback for entity types outside the shared enum
 *  (e.g. a co-DM 'map' draft, #313/#306). */
export function iconFor(entityType: Proposal['entityType']): string {
  if (entityType === 'story_arc') return 'open-book';
  if (entityType === 'story_beat') return 'bookmarklet';
  return entityIcon[entityType] ?? ENTITY_ICON.location;
}

/** Entity glyph + title, shared by the pending/history rows. */
export function EntityTitle({ slug, children }: { slug: string; children: ReactNode }) {
  return (
    <>
      <GameIcon slug={slug} size={UI_ICON_SIZE.sm} className="inline align-text-bottom mr-1.5 text-[var(--color-accent)]" /> {children}
    </>
  );
}

export function actionLabel(t: TFunction, action: Proposal['action']): string {
  return t(`proposals.action.${action}`);
}

export function entityTypeLabel(t: TFunction, entityType: string): string {
  return t(`proposals.type.${entityType}`, { defaultValue: entityType.replaceAll('_', ' ') });
}

export function proposalTitle(t: TFunction, p: Proposal): string {
  const words = { action: actionLabel(t, p.action), type: entityTypeLabel(t, p.entityType) };
  // An update that leaves the name alone does not say it, but what it was filed against does.
  const { name, title } = { ...p.snapshot, ...(p.action === 'delete' ? {} : p.payload) };
  const called = typeof name === 'string' ? name : title;
  if (typeof called === 'string' && called) return t('proposals.titleNamed', { ...words, name: called });
  return p.entityId ? t('proposals.titleNumbered', { ...words, id: p.entityId }) : t('proposals.titlePlain', words);
}

/** How the server answered for one of several proposals. */
export type BatchAnswer = { id: number; ok: boolean; status?: number; error?: string; code?: string; changed?: string[] };

/** Why that one could not be answered, as when it is answered alone. */
export function batchFailure(t: TFunction, { status, error, code, changed }: BatchAnswer): string {
  return translateApiError(
    new ApiError(status ?? 409, error ?? t('proposals.unknownError'), [], code, undefined, undefined, undefined, undefined, undefined, changed),
    t,
  );
}

const GIST_FIELDS = 3;
const GIST_VALUE_CHARS = 60;

type Line = ProposalChange & { label: string; known: boolean };

/**
 * What is new, or what changes from `snapshot`, the state that an update was written for. That is what
 * approving writes. What an update leaves alone is not in it: that may be different by now (#2564).
 */
function linesOf(payload: Record<string, unknown>, snapshot: Record<string, unknown> | null): Line[] {
  const changes = snapshot ? proposalChanges(snapshot, payload) : Object.entries(payload).map(([field, after]) => ({ field, before: undefined, after }) as ProposalChange);
  return changes.map((change) => ({
    ...change,
    label: change.entry === undefined ? change.field : `${change.field}: ${change.entry}`,
    known: change.entry === undefined ? snapshot !== null && change.field in snapshot : change.before !== undefined,
  }));
}

/** What is new or what changes, short enough for a line below the title. `complete`: there is no more to read. */
export function proposalGist({ action, payload, snapshot, removeNotFound }: Proposal): { text: string; complete: boolean } {
  if (action === 'delete') return { text: '', complete: false };
  // The title says what is created.
  const fields = linesOf(payload, snapshot).filter(({ field, known }) => known || !['name', 'title'].includes(field));
  let complete = fields.length <= GIST_FIELDS && !removeNotFound;
  const short = (value: unknown) => {
    const text = formatValue(value);
    if (text.length <= GIST_VALUE_CHARS) return text;
    complete = false;
    return `${text.slice(0, GIST_VALUE_CHARS).trimEnd()}…`;
  };
  const text = fields.slice(0, GIST_FIELDS)
    .map(({ label, known, before, after }) => `${label}: ${known ? `${short(before)} → ` : ''}${short(after)}`)
    .join(' · ');
  return { text, complete };
}

/** Delete proposals carry no payload — show the snapshot of what would be removed. */
export function DeleteView({ snapshot }: { snapshot: Record<string, unknown> | null }) {
  const { t } = useTranslation();
  if (snapshot === null) {
    return <p className="text-xs text-secondary">{t('proposals.willDeleteEntity')}</p>;
  }
  const entries = Object.entries(snapshot).filter(([, v]) => v !== null && v !== '' && !(Array.isArray(v) && v.length === 0));
  return (
    <div className="border border-[var(--color-divider)] rounded-[var(--radius-md)] overflow-hidden">
      <div className="px-3 py-1.5 text-[11px] text-red-400 border-b border-[var(--color-divider)]">{t('proposals.willDelete')}</div>
      {entries.slice(0, 8).map(([key, value], i) => (
        <div
          key={key}
          className="flex gap-2.5 px-3 py-2 text-[12.5px] items-baseline"
          style={i > 0 ? { borderTop: '1px solid var(--color-divider)' } : undefined}
        >
          <span className="text-muted w-[86px] shrink-0 text-[11px]">{key}</span>
          <span className="line-through text-secondary whitespace-pre-wrap break-all">{formatValue(value)}</span>
        </div>
      ))}
    </div>
  );
}

export function DiffView({ payload, snapshot }: { payload: Record<string, unknown>; snapshot: Record<string, unknown> | null }) {
  const { t } = useTranslation();
  const lines = linesOf(payload, snapshot);
  if (lines.length === 0) {
    return <p className="text-xs text-secondary">{t(Object.keys(payload).length === 0 ? 'proposals.noFields' : 'proposals.changesNothing')}</p>;
  }
  // `snapshot` is the entity's state captured at propose time (update proposals only —
  // null for creates and for proposals recorded before the server grew snapshots), so
  // changed fields render as "field: old -> new" with the old value struck through, as
  // the design depicts. Without a snapshot we fall back to field -> proposed value.
  return (
    <div className="border border-[var(--color-divider)] rounded-[var(--radius-md)] overflow-hidden">
      {lines.map(({ label, known, before, after }, i) => (
        <div
          key={label}
          className="flex gap-2.5 px-3 py-2 text-[12.5px] items-baseline"
          style={i > 0 ? { borderTop: '1px solid var(--color-divider)' } : undefined}
        >
          <span className="text-muted w-[86px] shrink-0 text-[11px] break-words">{label}</span>
          {known && (
            <span className="line-through text-secondary whitespace-pre-wrap break-all shrink-0 max-w-[45%]">
              {formatValue(before)}
            </span>
          )}
          <span style={{ color: 'var(--color-accent-300)' }} className="whitespace-pre-wrap break-all">
            {`→ ${formatValue(after)}`}
          </span>
        </div>
      ))}
    </div>
  );
}

/** What a suggestion asks to take off a character sheet that is not on it. The difference shows nothing of that. */
export function RemoveNotFound({ entries }: { entries: Proposal['removeNotFound'] }) {
  const { t } = useTranslation();
  if (!entries) return null;
  return (
    <p className="text-xs text-secondary break-words m-0">
      {t('proposals.removeNotFound', { names: entries.map(({ field, name }) => `${field}: ${name}`).join(', ') })}
    </p>
  );
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}
