/**
 * Threaded discussion (issue #123). Renders the comment thread for any campaign
 * entity (quest, NPC, location, session, character, campaign, encounter, faction)
 * via EntityDiscussion on each supported detail surface (issue #439). Comments are
 * visible only to campaign members who can see the anchored entity (hidden/secret
 * entities and undiscovered locations return 404 for non-DMs); author-or-DM may
 * edit/delete. One level of threading: top-level comments, with replies nested one deep.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Character, Comment, CommentReplyPage, CommentThread, CommentThreadPage, EntityType } from '@campfire/schema';
import { COMMENTS_THREAD_DEFAULT_LIMIT } from '@campfire/schema';
import { api, API, isStaleWrite } from '../../lib/api';
import { useAuth } from '../../app/auth';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { useAnnounce } from '../../components/Announcer';
import { Field, sanitizeFieldPrefix } from '../../components/Field';
import {
  COMMENTS_COMPOSE_PREFIX,
  COMMENTS_EDIT_PREFIX,
  COMMENTS_FIELD,
} from '../../components/formFieldLabels';
import { Btn, ErrorNote } from '../../components/ui';
import { Markdown } from '../../components/Markdown';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { entityTargetProps } from '../../lib/entityLinks';
import { StaleWriteConflict, type ConflictField } from '../../components/StaleWriteConflict';
import { RevisionHistoryPanel } from '../../components/RevisionHistoryPanel';
import { ReportButton } from '../moderation/ReportDialog';
import { timeAgo, useTimeTick } from '../../lib/format';
import { markCommentThreadRead } from './useCommentThreadState';

interface CommentDraft { body: string }

type LoadedThread = CommentThread & {
  /** Replies merged from preview + any load-more pages (deduped by id). */
  loadedReplies: Comment[];
  replyNextCursor: string | null;
  replyHasMore: boolean;
  loadingMoreReplies: boolean;
};

function mergeReplies(existing: Comment[], incoming: Comment[]): Comment[] {
  const seen = new Set(existing.map((c) => c.id));
  const merged = [...existing];
  for (const reply of incoming) {
    if (!seen.has(reply.id)) {
      seen.add(reply.id);
      merged.push(reply);
    }
  }
  return merged;
}

function threadQuery(
  campaignId: number,
  entityType: EntityType,
  entityId: number,
  cursor?: string,
): string {
  const params = new URLSearchParams({
    entityType,
    entityId: String(entityId),
    limit: String(COMMENTS_THREAD_DEFAULT_LIMIT),
  });
  if (cursor) params.set('cursor', cursor);
  return `${API}/campaigns/${campaignId}/comments?${params.toString()}`;
}

function repliesQuery(
  campaignId: number,
  entityType: EntityType,
  entityId: number,
  rootId: number,
  cursor?: string,
): string {
  const params = new URLSearchParams({
    entityType,
    entityId: String(entityId),
  });
  if (cursor) params.set('cursor', cursor);
  return `${API}/campaigns/${campaignId}/comments/${rootId}/replies?${params.toString()}`;
}

export function CommentsThread({
  campaignId,
  entityType,
  entityId,
}: {
  campaignId: number;
  entityType: EntityType;
  entityId: number;
}) {
  useTimeTick();
  const { t } = useTranslation();
  const { me } = useAuth();
  const myUserId = me ? String(me.user.id) : null;
  const { isDm, canMemberWrite } = useCampaignAccess();

  const [threads, setThreads] = useState<LoadedThread[]>([]);
  const [totalComments, setTotalComments] = useState(0);
  const [hasMoreThreads, setHasMoreThreads] = useState(false);
  const [nextThreadCursor, setNextThreadCursor] = useState<string | null>(null);
  const [loadingMoreThreads, setLoadingMoreThreads] = useState(false);
  const [ownedCharacters, setOwnedCharacters] = useState<Character[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Apart from `error`: every reload clears it, and must not take the reason a change failed with it.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [replyTo, setReplyTo] = useState<number | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<number | null>(null);
  const loadSequence = useRef(0);

  const toLoadedThread = useCallback((thread: CommentThread): LoadedThread => ({
    ...thread,
    loadedReplies: thread.replies,
    replyNextCursor: thread.replyNextCursor,
    replyHasMore: thread.replyHasMore,
    loadingMoreReplies: false,
  }), []);

  // Roster is fetched once per campaign/user — not on every comment reload.
  useEffect(() => {
    let cancelled = false;
    if (myUserId == null) {
      setOwnedCharacters([]);
      return;
    }
    void api
      .get<Character[]>(`${API}/campaigns/${campaignId}/characters`)
      .then((characterList) => {
        if (cancelled) return;
        setOwnedCharacters(characterList.filter((character) => character.ownerUserId === myUserId));
      })
      .catch(() => {
        if (!cancelled) setOwnedCharacters([]);
      });
    return () => {
      cancelled = true;
    };
  }, [campaignId, myUserId]);

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setLoadingMoreThreads(false);
    setLoadError(null);
    try {
      const page = await api.get<CommentThreadPage>(
        threadQuery(campaignId, entityType, entityId),
      );
      if (sequence !== loadSequence.current) return;
      setThreads(page.items.map(toLoadedThread));
      setTotalComments(page.totalComments);
      setHasMoreThreads(page.hasMore);
      setNextThreadCursor(page.nextCursor);
      // Issue #829: opening the thread reads it — advance the caller's read cursor
      // so unread state (session-card badge, discussion inbox) clears. This is the
      // "deep-link to the exact comment; retain unread until read" clear step: a
      // notification deep-link lands here and is marked read on view. Fire-and-forget
      // for DEV_AUTH dev users (no thread state) and network errors so the UI never
      // depends on it; only real (numeric) members hold read state.
      if (myUserId && /^\d+$/.test(myUserId)) {
        void markCommentThreadRead(campaignId, entityType, entityId).catch(() => {
          /* best-effort: unread stays until the next successful view */
        });
      }
    } catch {
      if (sequence !== loadSequence.current) return;
      setLoadError(t('comments.loadFailed'));
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
    }
  }, [campaignId, entityType, entityId, toLoadedThread, myUserId, t]);

  const loadMoreThreads = useCallback(async () => {
    if (!nextThreadCursor || loadingMoreThreads || loading) return;
    const sequence = loadSequence.current;
    setLoadingMoreThreads(true);
    setError(null);
    try {
      const page = await api.get<CommentThreadPage>(
        threadQuery(campaignId, entityType, entityId, nextThreadCursor),
      );
      if (sequence !== loadSequence.current) return;
      setThreads((prev) => {
        const seen = new Set(prev.map((thread) => thread.root.id));
        return [...prev, ...page.items.filter((thread) => !seen.has(thread.root.id)).map(toLoadedThread)];
      });
      setTotalComments(page.totalComments);
      setHasMoreThreads(page.hasMore);
      setNextThreadCursor(page.nextCursor);
    } catch {
      if (sequence !== loadSequence.current) return;
      setError(t('comments.loadMoreFailed'));
    } finally {
      setLoadingMoreThreads(false);
    }
  }, [campaignId, entityType, entityId, nextThreadCursor, loadingMoreThreads, loading, toLoadedThread, t]);

  const loadMoreReplies = useCallback(async (rootId: number) => {
    const thread = threads.find((t) => t.root.id === rootId);
    if (!thread?.replyHasMore || !thread.replyNextCursor || thread.loadingMoreReplies) return;
    setError(null);
    setThreads((prev) =>
      prev.map((t) => (t.root.id === rootId ? { ...t, loadingMoreReplies: true } : t)),
    );
    try {
      const page = await api.get<CommentReplyPage>(
        repliesQuery(campaignId, entityType, entityId, rootId, thread.replyNextCursor),
      );
      setThreads((prev) =>
        prev.map((t) =>
          t.root.id === rootId
            ? {
                ...t,
                loadedReplies: mergeReplies(t.loadedReplies, page.items),
                replyCount: page.replyCount,
                replyHasMore: page.hasMore,
                replyNextCursor: page.nextCursor,
                loadingMoreReplies: false,
              }
            : t,
        ),
      );
    } catch {
      setError(t('comments.loadRepliesFailed'));
      setThreads((prev) =>
        prev.map((t) => (t.root.id === rootId ? { ...t, loadingMoreReplies: false } : t)),
      );
    }
  }, [campaignId, entityType, entityId, threads, t]);

  useEffect(() => setError(null), [campaignId, entityType, entityId]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  useEffect(() => {
    const refreshAfterResume = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', refreshAfterResume);
    return () => document.removeEventListener('visibilitychange', refreshAfterResume);
  }, [load]);

  function canModerate(c: Comment): boolean {
    return canMemberWrite && (isDm || (myUserId !== null && c.authorUserId === myUserId));
  }

  async function remove(id: number) {
    setError(null);
    try {
      await api.delete(`${API}/comments/${id}`);
      setConfirmingDelete(null);
      await load();
    } catch {
      setError(t('comments.deleteFailed'));
    }
  }

  return (
    <section
      id={`discussion-${entityType}-${entityId}`}
      className="space-y-3"
      aria-labelledby={`discussion-heading-${entityType}-${entityId}`}
    >
      <h3 id={`discussion-heading-${entityType}-${entityId}`} className="card-kicker font-bold flex items-center gap-2">
        {t('comments.title')}
        {totalComments > 0 && <span className="tag">{totalComments}</span>}
      </h3>
      {error && <ErrorNote message={error} onDismiss={() => setError(null)} />}
      {loadError && <ErrorNote message={loadError} onRetry={load} />}

      {loading ? (
        <p className="text-sm text-secondary">{t('comments.loading')}</p>
      ) : threads.length === 0 ? (
        <p className="text-sm text-secondary">{t('comments.empty')}</p>
      ) : (
        <>
        <ul className="space-y-3 list-none p-0 m-0">
          {threads.map(({ root, loadedReplies, replyCount, replyHasMore, loadingMoreReplies }) => (
            <li key={root.id} className="space-y-2">
              <CommentCard
                comment={root}
                campaignId={campaignId}
                canModerate={canModerate(root)}
                onReply={canMemberWrite ? () => setReplyTo(replyTo === root.id ? null : root.id) : undefined}
                onDelete={() => setConfirmingDelete(root.id)}
                onChanged={load}
              />
              {loadedReplies.length > 0 && (
                <ul className="space-y-2 list-none p-0 m-0 ms-5 border-s border-slate-800 ps-4">
                  {loadedReplies.map((reply) => (
                    <li key={reply.id}>
                      <CommentCard
                        comment={reply}
                        campaignId={campaignId}
                        canModerate={canModerate(reply)}
                        onDelete={() => setConfirmingDelete(reply.id)}
                        onChanged={load}
                      />
                    </li>
                  ))}
                </ul>
              )}
              {replyHasMore && (
                <div className="ms-5 ps-4">
                  <Btn density="xs"
                    ghost
                    className="text-xs"
                    onClick={() => void loadMoreReplies(root.id)}
                    disabled={loadingMoreReplies}
                  >
                    {loadingMoreReplies
                      ? t('comments.loadingReplies')
                      : t('comments.moreReplies', { count: replyCount - loadedReplies.length })}
                  </Btn>
                </div>
              )}
              {replyTo === root.id && canMemberWrite && (
                <div className="ms-5 ps-4">
                  <ComposeBox
                    campaignId={campaignId}
                    entityType={entityType}
                    entityId={entityId}
                    parentId={root.id}
                    placeholder={t('comments.writeReply')}
                    ownedCharacters={ownedCharacters}
                    onPosted={() => {
                      setReplyTo(null);
                      void load();
                    }}
                    onCancel={() => setReplyTo(null)}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
        {hasMoreThreads && (
          <div className="pt-1">
            <Btn density="xs"
              ghost
              className="text-xs"
              onClick={() => void loadMoreThreads()}
              disabled={loadingMoreThreads}
            >
              {loadingMoreThreads ? t('comments.loadingMore') : t('comments.older')}
            </Btn>
          </div>
        )}
        </>
      )}

      {canMemberWrite && (
      <ComposeBox
        campaignId={campaignId}
        entityType={entityType}
        entityId={entityId}
        parentId={null}
        placeholder={t('comments.write')}
        ownedCharacters={ownedCharacters}
        onPosted={load}
      />
      )}

      {confirmingDelete !== null && (
        <ConfirmDialog
          title={t('comments.deleteDialog.title')}
          body={t('comments.deleteDialog.body')}
          confirmLabel={t('common.delete')}
          onConfirm={() => remove(confirmingDelete)}
          onCancel={() => setConfirmingDelete(null)}
        />
      )}
    </section>
  );
}

function CommentCard({
  comment,
  campaignId,
  canModerate,
  onReply,
  onDelete,
  onChanged,
}: {
  comment: Comment;
  campaignId: number;
  canModerate: boolean;
  onReply?: () => void;
  onDelete: () => void;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const conflictFields: Array<ConflictField<CommentDraft>> = [{ key: 'body', label: t('comments.comment'), merge: true }];
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment.body);
  const [base, setBase] = useState<CommentDraft>({ body: comment.body });
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState(comment.updatedAt);
  const [conflict, setConflict] = useState<{ base: CommentDraft; theirs: CommentDraft } | null>(null);
  const [historyNonce, setHistoryNonce] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editReactId = useId();
  const editPrefix = `${COMMENTS_EDIT_PREFIX}-${sanitizeFieldPrefix(editReactId)}`;
  const accountLabel = comment.authorName || comment.authorUserId;
  const characterLabel = comment.inCharacter ? comment.characterName?.trim() : null;

  const [restoring, setRestoring] = useState(false);

  async function restoreComment() {
    setRestoring(true);
    setError(null);
    try {
      await api.post(`${API}/comments/${comment.id}/restore`);
      onChanged();
    } catch {
      setError(t('comments.restoreFailed'));
    } finally {
      setRestoring(false);
    }
  }

  async function save() {
    // Server rejects identical bodies with 400; treat an unchanged draft as a
    // successful no-op so Save never surfaces a spurious error toast.
    if (draft === comment.body) {
      setEditing(false);
      setError(null);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.patch(`${API}/comments/${comment.id}`, { body: draft, expectedUpdatedAt });
      setEditing(false);
      setConflict(null);
      setHistoryNonce((value) => value + 1);
      onChanged();
    } catch (err) {
      if (isStaleWrite(err)) {
        try {
          const latest = await api.get<Comment>(`${API}/comments/${comment.id}`);
          const theirs = { body: latest.body };
          setConflict({ base, theirs });
          setBase(theirs);
          setExpectedUpdatedAt(latest.updatedAt);
        } catch {
          setError(t('comments.conflictLoadFailed'));
        }
      } else {
        setError(t('comments.saveFailed'));
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-3 space-y-2" {...entityTargetProps('comment', comment.id)}>
      <div className="flex items-start gap-2 min-w-0">
        {characterLabel && (
          <CharacterAvatar name={characterLabel} avatarUrl={comment.characterAvatarUrl} />
        )}
        <div className="flex items-center gap-2 flex-wrap text-xs min-w-0">
          <span className="font-bold text-slate-300 break-words">{characterLabel || accountLabel}</span>
          {comment.inCharacter && <span className="tag tag-accent">{t('comments.inCharacter')}</span>}
          {characterLabel && (
            <span className="text-secondary" aria-label={t('comments.postedByAccount', { name: accountLabel })}>
              {t('comments.postedBy', { name: accountLabel })}
            </span>
          )}
          <span className="text-timestamp">{timeAgo(comment.createdAt)}</span>
          {comment.updatedAt !== comment.createdAt && (
            // Issue #783: when a NON-author edited the comment (editedBy set), say so
            // honestly instead of a bare "edited" — the author of record never wrote
            // the current body. A self-edit has no editedBy, so it stays a plain badge.
            // Only a DM may edit for others, so that much is known even without a name.
            <span className="text-secondary italic">
              {comment.editedByName
                ? t('comments.editedBy', { name: comment.editedByName })
                : t(comment.editedBy ? 'comments.editedByDm' : 'comments.edited')}
            </span>
          )}
        </div>
      </div>
      {error && <ErrorNote message={error} />}
      {editing ? (
        <div className="space-y-2" data-testid="comment-edit">
          {conflict && (
            <StaleWriteConflict
              base={conflict.base}
              mine={{ body: draft }}
              theirs={conflict.theirs}
              fields={conflictFields}
              onResolve={(_key, value) => setDraft(String(value))}
              onReloadAll={() => { setDraft(conflict.theirs.body); setBase(conflict.theirs); setConflict(null); }}
            />
          )}
          <Field
            idPrefix={editPrefix}
            name={COMMENTS_FIELD.body}
            as="textarea"
            label={t('comments.edit')}
            labelClassName="text-[10px] text-slate-300 font-bold uppercase tracking-wide"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            help={t('comments.editHelp')}
            minHeight={80}
            required
          />
          <div className="flex gap-2 justify-end">
            <Btn density="xs" ghost className="text-xs" onClick={() => setEditing(false)}>
              {t('common.cancel')}
            </Btn>
            <Btn density="xs" className="text-xs" onClick={save} disabled={saving}>
              {saving ? t('common.saving') : conflict ? t('comments.saveResolution') : t('common.save')}
            </Btn>
          </div>
        </div>
      ) : (
        <div className="text-sm">
          <Markdown>{comment.body}</Markdown>
        </div>
      )}
      {!editing && (
        <div className="flex gap-3 text-xs">
          {onReply && (
            <button onClick={onReply} className="text-secondary hover:text-[var(--color-neutral-300)]">
              {t('comments.reply')}
            </button>
          )}
          {comment.deletedAt !== null ? (
            canModerate && (
              <button
                onClick={restoreComment}
                disabled={restoring}
                className="text-[var(--color-accent)] hover:underline font-semibold disabled:opacity-50"
              >
                {restoring ? t('comments.restoring') : t('comments.restore')}
              </button>
            )
          ) : (
            <>
              {canModerate && (
                <button
                  onClick={() => {
                    setDraft(comment.body);
                    setBase({ body: comment.body });
                    setExpectedUpdatedAt(comment.updatedAt);
                    setConflict(null);
                    setEditing(true);
                  }}
                  className="text-secondary hover:text-[var(--color-neutral-300)]"
                >
                  {t('common.edit')}
                </button>
              )}
              {canModerate && (
                <button onClick={onDelete} className="text-rose-400 hover:text-rose-300">
                  {t('common.delete')}
                </button>
              )}
              {comment.quarantinedAt === null && (
                <ReportButton campaignId={campaignId} targetType="comment" targetId={comment.id} />
              )}
            </>
          )}
        </div>
      )}
      {canModerate && !editing && comment.deletedAt === null && (
        <RevisionHistoryPanel
          entityType="comment"
          entityId={comment.id}
          currentSnapshot={{ body: comment.body }}
          expectedUpdatedAt={comment.updatedAt}
          reloadNonce={historyNonce}
          onRestored={() => { setHistoryNonce((value) => value + 1); onChanged(); }}
          label={t('comments.history')}
        />
      )}
    </div>
  );
}

function CharacterAvatar({ name, avatarUrl }: { name: string; avatarUrl: string | null }) {
  const [failed, setFailed] = useState(false);
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('') || '?';

  if (avatarUrl && !failed) {
    return (
      <img
        src={avatarUrl}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="h-9 w-9 shrink-0 rounded-full object-cover border border-slate-700"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="h-9 w-9 shrink-0 rounded-full border border-slate-700 bg-slate-800 grid place-items-center text-[11px] font-bold text-slate-300"
    >
      {initials}
    </span>
  );
}

function ComposeBox({
  campaignId,
  entityType,
  entityId,
  parentId,
  placeholder,
  ownedCharacters,
  onPosted,
  onCancel,
}: {
  campaignId: number;
  entityType: EntityType;
  entityId: number;
  parentId: number | null;
  placeholder: string;
  ownedCharacters: Character[];
  onPosted: () => void;
  onCancel?: () => void;
}) {
  const { t } = useTranslation();
  const announce = useAnnounce();
  const composeReactId = useId();
  const composePrefix = `${COMMENTS_COMPOSE_PREFIX}-${sanitizeFieldPrefix(composeReactId)}`;
  const [body, setBody] = useState('');
  const [inCharacter, setInCharacter] = useState(false);
  const [characterId, setCharacterId] = useState<number | null>(null);
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [speakerNotice, setSpeakerNotice] = useState<string | null>(null);

  // Keep the selection inside the live owned roster. Ownership can change while the
  // compose box is open (delete/transfer + thread reload); a stale id would otherwise
  // still enable Post and hit a confusing server 404.
  const selectedCharacterId =
    characterId != null && ownedCharacters.some((character) => character.id === characterId)
      ? characterId
      : null;

  useEffect(() => {
    if (!inCharacter) return;
    if (ownedCharacters.length === 0) {
      setInCharacter(false);
      setCharacterId(null);
      const message = t('comments.speakerNone');
      setSpeakerNotice(message);
      announce(message);
      return;
    }
    // Stale speaker left the roster: clear selection (do not silently switch) and
    // require an explicit choice, with visible + announced feedback.
    if (characterId != null && selectedCharacterId == null) {
      setCharacterId(null);
      const message = t('comments.speakerGone');
      setSpeakerNotice(message);
      announce(message);
    }
  }, [announce, characterId, inCharacter, ownedCharacters.length, selectedCharacterId, t]);

  async function post() {
    if (!body.trim()) return;
    if (inCharacter && selectedCharacterId == null) return;
    setPosting(true);
    setError(null);
    try {
      await api.post(`${API}/campaigns/${campaignId}/comments`, {
        entityType,
        entityId,
        parentId: parentId ?? undefined,
        body,
        inCharacter,
        characterId: inCharacter ? selectedCharacterId : undefined,
      });
      setBody('');
      setInCharacter(false);
      setCharacterId(null);
      onPosted();
    } catch {
      setError(t('comments.postFailed'));
    } finally {
      setPosting(false);
    }
  }

  return (
    <div className="space-y-2" data-testid="comments-compose">
      {error && <ErrorNote message={error} />}
      {speakerNotice && (
        <p role="status" className="text-xs text-amber-300/90">
          {speakerNotice}
        </p>
      )}
      <Field
        idPrefix={composePrefix}
        name={COMMENTS_FIELD.body}
        as="textarea"
        label={t('comments.comment')}
        labelClassName="text-[10px] text-slate-300 font-bold uppercase tracking-wide"
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder={placeholder}
        help={t('comments.commentHelp')}
        minHeight={72}
        required
      />
      <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3 sm:justify-end">
        <label
          className={`flex items-center gap-1.5 text-xs me-auto ${ownedCharacters.length ? 'text-secondary cursor-pointer' : 'text-secondary cursor-not-allowed'}`}
          title={ownedCharacters.length ? undefined : t('comments.needCharacter')}
        >
          <input
            type="checkbox"
            checked={inCharacter}
            disabled={ownedCharacters.length === 0}
            onChange={(e) => {
              const checked = e.target.checked;
              setSpeakerNotice(null);
              setInCharacter(checked);
              setCharacterId(
                checked
                  ? (selectedCharacterId ?? ownedCharacters[0]?.id ?? null)
                  : null,
              );
            }}
          />
          {t('comments.inCharacter')}
        </label>
        {inCharacter && (
          <Field
            idPrefix={composePrefix}
            name={COMMENTS_FIELD.characterId}
            as="select"
            label={t('comments.speaker')}
            labelClassName="text-xs text-slate-400"
            className="field min-w-0 sm:max-w-[18rem]"
            selectClassName="cf-select text-xs w-full cf-density-xs"
            value={selectedCharacterId != null ? String(selectedCharacterId) : ''}
            onChange={(e) => {
              const next = Number(e.target.value);
              setSpeakerNotice(null);
              setCharacterId(
                Number.isInteger(next) && ownedCharacters.some((character) => character.id === next)
                  ? next
                  : null,
              );
            }}
            help={t('comments.speakerHelp')}
            required
          >
            {selectedCharacterId == null && (
              <option value="" disabled>
                {t('comments.chooseSpeaker')}
              </option>
            )}
            {ownedCharacters.map((character) => (
              <option key={character.id} value={character.id}>{character.name}</option>
            ))}
          </Field>
        )}
        {onCancel && (
          <Btn density="xs" ghost className="text-xs" onClick={onCancel}>
            {t('common.cancel')}
          </Btn>
        )}
        <Btn density="xs"
          className="text-xs self-end sm:self-auto"
          onClick={post}
          disabled={posting || !body.trim() || (inCharacter && selectedCharacterId == null)}
        >
          {posting ? t('comments.posting') : t('comments.post')}
        </Btn>
      </div>
    </div>
  );
}
