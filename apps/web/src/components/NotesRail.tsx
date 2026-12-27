/**
 * "My notes on this <entity>" rail — shared by quest/npc/location/session/character pages.
 * Shows the caller's notes (+ party-shared from others) anchored to an entity, with the
 * private → DM → party → whisper visibility toggle from the design package. A whisper
 * (issue #127) is a per-player secret anchored to this entity — "only the rogue notices
 * the trap door" lives right on the location/NPC page for that one player.
 *
 * Visibility controls use radiogroup / aria-checked semantics (issue #452) so exactly
 * one scope is selected and secret implications are announced.
 */
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { CampaignMember, Note, NoteListPage } from '@campfire/schema';
import { NOTES_LIST_MAX_LIMIT } from '@campfire/schema';
import { api, API } from '../lib/api';
import { Card, Chip, Btn, ErrorNote, type ChipVariant } from './ui';
import { Field, sanitizeFieldPrefix } from './Field';
import {
  NOTES_COMPOSE_PREFIX,
  NOTES_FIELD,
} from './formFieldLabels';
import { Markdown } from './Markdown';
import { GameIcon } from './GameIcon';
import { NOTE_VISIBILITY_ICON, UI_ICON_SIZE } from '../lib/uiIcons';
import { NOTE_VISIBILITY_ORDER, noteVisibilityOptionLabel } from './noteVisibilityA11y';

const visMeta: Record<Note['visibility'], { chip: ChipVariant; slug: string }> = {
  private: { chip: 'private', slug: NOTE_VISIBILITY_ICON.private },
  dm_shared: { chip: 'dm', slug: NOTE_VISIBILITY_ICON.dm_shared },
  party_shared: { chip: 'party', slug: NOTE_VISIBILITY_ICON.party_shared },
  whisper: { chip: 'whisper', slug: NOTE_VISIBILITY_ICON.whisper },
};

/** Inline visibility label with its icon, for chips and the compose toggle. */
function VisLabel({ visibility }: { visibility: Note['visibility'] }) {
  const { t } = useTranslation();
  const m = visMeta[visibility];
  return (
    <span className="inline-flex items-center gap-1">
      <GameIcon slug={m.slug} size={UI_ICON_SIZE.xs} /> {t(`notes.visibility.name.${visibility}`)}
    </span>
  );
}

export function NotesRail({ campaignId, entityType, entityId }: { campaignId: number; entityType: Note['entityType']; entityId: number }) {
  const { t } = useTranslation();
  const [notes, setNotes] = useState<Note[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [members, setMembers] = useState<CampaignMember[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [body, setBody] = useState('');
  const [visibility, setVisibility] = useState<Note['visibility']>('private');
  const [whisperTo, setWhisperTo] = useState('');
  const [saving, setSaving] = useState(false);
  const reactId = useId();
  // Mount-local prefix so multiple NotesRails never collide; still predictable
  // enough for tests via the NOTES_COMPOSE_PREFIX fragment.
  const idPrefix = `${NOTES_COMPOSE_PREFIX}-${sanitizeFieldPrefix(reactId)}`;
  const visHelpId = `${idPrefix}-vis-help`;
  const radioRefs = useRef<Partial<Record<Note['visibility'], HTMLButtonElement | null>>>({});

  const notesUrl = useCallback(
    (cursor?: string) => {
      const params = new URLSearchParams();
      params.set('entityType', String(entityType));
      params.set('entityId', String(entityId));
      params.set('limit', String(NOTES_LIST_MAX_LIMIT));
      if (cursor) params.set('cursor', cursor);
      return `${API}/campaigns/${campaignId}/notes?${params.toString()}`;
    },
    [campaignId, entityType, entityId],
  );

  const load = useCallback(async () => {
    setError(null);
    try {
      // Entity rails are typically small, but consume the paginated page shape (issue #608)
      // and surface hasMore via a "Show more" control so nothing is silently truncated when
      // an entity accumulates more notes than a single page.
      const page = await api.get<NoteListPage>(notesUrl());
      setNotes(page.items);
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor ?? null);
    } catch {
      setError(t('notes.rail.loadFailed'));
    }
  }, [notesUrl, t]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await api.get<NoteListPage>(notesUrl(nextCursor));
      setNotes((prev) => {
        const seen = new Set(prev.map((n) => n.id));
        return [...prev, ...page.items.filter((n) => !seen.has(n.id))];
      });
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor ?? null);
    } catch {
      setError(t('notes.rail.loadMoreFailed'));
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursor, loadingMore, notesUrl, t]);

  useEffect(() => {
    void load();
  }, [load]);

  // Members for the whisper recipient picker — best-effort (empty picker on failure).
  useEffect(() => {
    let cancelled = false;
    api
      .get<CampaignMember[]>(`${API}/campaigns/${campaignId}/members`)
      .then((list) => {
        if (!cancelled) setMembers(list);
      })
      .catch(() => {
        /* picker stays empty */
      });
    return () => {
      cancelled = true;
    };
  }, [campaignId]);

  const whisperMissingRecipient = visibility === 'whisper' && !whisperTo;

  async function save() {
    if (!body.trim() || whisperMissingRecipient) return;
    setSaving(true);
    try {
      await api.post(`${API}/campaigns/${campaignId}/notes`, {
        body: body.trim(),
        visibility,
        entityType,
        entityId,
        ...(visibility === 'whisper' ? { recipientUserId: whisperTo } : {}),
      });
      setBody('');
      await load();
    } catch {
      setError(t('notes.rail.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  function onVisibilityKeyDown(e: KeyboardEvent<HTMLButtonElement>, current: Note['visibility']) {
    const idx = NOTE_VISIBILITY_ORDER.indexOf(current);
    if (idx < 0) return;
    let nextIdx: number;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % NOTE_VISIBILITY_ORDER.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + NOTE_VISIBILITY_ORDER.length) % NOTE_VISIBILITY_ORDER.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = NOTE_VISIBILITY_ORDER.length - 1;
    } else {
      return;
    }
    e.preventDefault();
    const next = NOTE_VISIBILITY_ORDER[nextIdx];
    setVisibility(next);
    radioRefs.current[next]?.focus();
  }

  return (
    <Card className="space-y-3" data-testid="notes-rail">
      <h2 className="card-kicker flex items-center gap-2 font-bold"><GameIcon slug="quill-ink" size={UI_ICON_SIZE.sm} /> {t('notes.rail.title')}</h2>
      {error && <ErrorNote message={error} onRetry={load} />}
      {notes.map((n) => (
        <div key={n.id} className="cf-inset p-3 space-y-1">
          <div className="flex items-center justify-between">
            <Chip variant={visMeta[n.visibility].chip}>
              {n.visibility === 'whisper' ? (
                <span className="inline-flex items-center gap-1">
                  <GameIcon slug={NOTE_VISIBILITY_ICON.whisper} size={UI_ICON_SIZE.xs} />{' '}
                  {n.recipientName ? t('notes.rail.whisperedTo', { name: n.recipientName }) : t('notes.visibility.name.whisper')}
                </span>
              ) : (
                <VisLabel visibility={n.visibility} />
              )}
            </Chip>
            <span className="text-[10px]" style={{ color: 'var(--color-text-secondary)' }}>
              {n.authorName || n.authorUserId}
            </span>
          </div>
          <Markdown className="!text-xs">{n.body}</Markdown>
        </div>
      ))}
      {hasMore && (
        <div className="flex justify-center">
          <Btn density="xs"
            type="button"
            ghost
            className="text-xs"
            disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? t('common.loading') : t('notes.rail.more')}
          </Btn>
        </div>
      )}
      <div className="space-y-2" data-testid="notes-compose">
        <Field
          idPrefix={idPrefix}
          name={NOTES_FIELD.body}
          as="textarea"
          label={t('notes.rail.body')}
          labelClassName="text-[10px] text-slate-300 font-bold uppercase tracking-wide"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          help={t('notes.rail.bodyHelp')}
          placeholder={t('notes.rail.placeholder')}
          minHeight={70}
        />
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div
            // No `flex-1`: the segmented control was authored for a narrow notes rail, but
            // on the character sheet it sits in the full-width column and grew to ~870px,
            // stretching four options across the page. It keeps `seg-wrap` so it still
            // wraps rather than clipping "Whisper" when the rail IS narrow.
            className="seg seg-wrap min-w-0"
            role="radiogroup"
            aria-label={t('notes.visibility.group')}
            aria-describedby={visHelpId}
            data-testid="note-visibility"
          >
            {NOTE_VISIBILITY_ORDER.map((v) => {
              const checked = visibility === v;
              return (
                <button
                  key={v}
                  ref={(el) => {
                    radioRefs.current[v] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  aria-label={noteVisibilityOptionLabel(t, v)}
                  tabIndex={checked ? 0 : -1}
                  onClick={() => setVisibility(v)}
                  onKeyDown={(e) => onVisibilityKeyDown(e, v)}
                  className="seg-opt"
                  style={
                    checked
                      ? { color: 'var(--color-accent)', boxShadow: 'inset 0 0 0 1px var(--color-accent)' }
                      : undefined
                  }
                >
                  <VisLabel visibility={v} />
                </button>
              );
            })}
          </div>
          <Btn onClick={save} disabled={saving || !body.trim() || whisperMissingRecipient} style={{ minHeight: 0, paddingTop: 8, paddingBottom: 8 }}>
            {t('common.save')}
          </Btn>
        </div>
        <p id={visHelpId} className="text-[11px] text-secondary m-0">
          {t(`notes.visibility.help.${visibility}`)}
        </p>
        {visibility === 'whisper' && (
          <Field
            idPrefix={idPrefix}
            name={NOTES_FIELD.whisperTo}
            as="select"
            label={
              <span className="inline-flex items-center gap-1">
                <GameIcon slug={NOTE_VISIBILITY_ICON.whisper} size={UI_ICON_SIZE.xs} /> {t('notes.rail.whisperTo')}
              </span>
            }
            labelClassName="text-[11px] text-slate-400"
            selectClassName="cf-input text-xs w-full cf-density-xs"
            value={whisperTo}
            onChange={(e) => setWhisperTo(e.target.value)}
            disabled={saving}
            help={t('notes.rail.whisperHelp')}
            required
          >
            <option value="">{t('notes.rail.choosePlayer')}</option>
            {members.map((m) => {
              const name = m.displayName || m.username || t('notes.rail.user', { id: m.userId });
              return (
                <option key={m.userId} value={String(m.userId)}>
                  {m.role === 'dm' ? t('notes.rail.dm', { name }) : name}
                </option>
              );
            })}
          </Field>
        )}
      </div>
    </Card>
  );
}
