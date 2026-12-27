import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { EntityRevision, RevisionEntityType } from '@campfire/schema';
import { api, API, ApiError } from '../lib/api';
import { Btn, Card, ErrorNote, Skeleton } from './ui';
import { Markdown } from './Markdown';
import { useDialog } from './useDialog';
import { useDisclosure } from './useDisclosure';
import { formatDateTime } from '../lib/format';

type Snapshot = Record<string, string | string[]>;
type DialogStep = 'inspect' | 'confirm';

const FIELD_LABEL_KEYS: Partial<Record<RevisionEntityType, Record<string, string>>> = {
  session: { recap: 'recap' },
  quest: { body: 'quest' },
  npc: { body: 'npc' },
  location: { body: 'location' },
  faction: { body: 'faction' },
  story_arc: { summary: 'arc' },
  story_beat: { body: 'beat' },
  note: { body: 'note' },
  timeline_calendar: { note: 'calendarNote' },
  timeline_event: { body: 'text' },
  comment: { body: 'text' },
  scheduled_session: { notes: 'scheduleNotes' },
  session_zero: {
    lines: 'lines',
    veils: 'veils',
    safetyTools: 'safetyTools',
    houseRules: 'houseRules',
    toneAndExpectations: 'tone',
  },
};

const SESSION_ZERO_FIELDS = ['lines', 'veils', 'safetyTools', 'houseRules', 'toneAndExpectations'] as const;

const MARKDOWN_FIELDS = new Set(['body', 'recap', 'summary', 'description', 'dmSecret']);

function fieldLabel(t: TFunction, entityType: RevisionEntityType, field: string): string {
  const known = FIELD_LABEL_KEYS[entityType]?.[field];
  if (known) return t(`revisions.field.${known}`);
  const words = field
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[._\s-]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  if (words.length === 0) return t('revisions.field.legacy');
  return words.map((word, index) => (index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word)).join(' ');
}

function formatDate(value: string): string {
  return formatDateTime(value);
}

/**
 * Honest provenance label for a historical version (issue #813).
 * Legacy rows (authorshipKnown=false) must NOT imply the replacer wrote the prose —
 * they are labeled "Replaced by … at …" instead.
 */
function revisionAttribution(t: TFunction, revision: EntityRevision): { primary: string; authorForAria: string } {
  if (!revision.authorshipKnown) {
    const name = revision.replacedByName.trim() || t('revisions.unknown');
    const when = revision.replacedAt ? formatDate(revision.replacedAt) : t('revisions.unknownTime');
    return {
      primary: t('revisions.replacedByAt', { name, when }),
      authorForAria: t('revisions.unknownReplacedBy', { name }),
    };
  }
  const name = revision.authorName.trim() || t('revisions.unknownAuthor');
  const author =
    revision.authorSource === 'ai'
      ? t('revisions.byAi', { author: name })
      : revision.authorSource === 'tool'
        ? revision.authorSourceDetail
          ? t('revisions.byToolNamed', { author: name, tool: revision.authorSourceDetail })
          : t('revisions.byTool', { author: name })
        : name;
  const timestamp = revision.createdAt ? formatDate(revision.createdAt) : t('revisions.unknownDate');
  return { primary: t('revisions.byAt', { author, when: timestamp }), authorForAria: author };
}

function snapshotFields(selected: Snapshot, current: Snapshot): string[] {
  const fields = new Set([...Object.keys(selected), ...Object.keys(current)]);
  return [...fields].sort((a, b) => {
    const aKnown = a === 'body' || a === 'recap' ? 0 : 1;
    const bKnown = b === 'body' || b === 'recap' ? 0 : 1;
    return aKnown - bKnown || a.localeCompare(b);
  });
}

function restorableField(entityType: RevisionEntityType): string {
  switch (entityType) {
    case 'session':
      return 'recap';
    case 'timeline_calendar':
      return 'note';
    case 'scheduled_session':
      return 'notes';
    case 'session_zero':
      return 'lines';
    case 'story_arc':
      return 'summary';
    default:
      return 'body';
  }
}

function snapshotValue(snapshot: Snapshot, field: string): string {
  const value = snapshot[field];
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string').join('\n');
  return typeof value === 'string' ? value : '';
}

function isMultiFieldEntity(entityType: RevisionEntityType): boolean {
  return entityType === 'session_zero';
}

function canRestoreRevision(entityType: RevisionEntityType, snapshot: Snapshot): boolean {
  if (isMultiFieldEntity(entityType)) {
    return SESSION_ZERO_FIELDS.some((field) => field in snapshot);
  }
  const field = restorableField(entityType);
  return field in snapshot;
}

function valuesMatch(entityType: RevisionEntityType, selected: Snapshot, current: Snapshot): boolean {
  if (isMultiFieldEntity(entityType)) {
    const fields = new Set([...Object.keys(selected), ...Object.keys(current)]);
    return [...fields].every((field) => snapshotValue(selected, field) === snapshotValue(current, field));
  }
  const field = restorableField(entityType);
  return field in selected && snapshotValue(selected, field) === snapshotValue(current, field);
}

function PreviewValue({ field, value, missing }: { field: string; value: string; missing: boolean }) {
  const { t } = useTranslation();
  if (missing) return <p className="text-sm italic text-slate-400">{t('revisions.notRecordedHere')}</p>;
  if (value === '') return <p className="text-sm italic text-slate-400">{t('revisions.empty')}</p>;
  if (MARKDOWN_FIELDS.has(field)) return <Markdown className="break-words">{value}</Markdown>;
  return <p className="whitespace-pre-wrap break-words text-sm text-slate-300">{value}</p>;
}

function RevisionDialog({
  revision,
  entityType,
  currentSnapshot,
  step,
  restoring,
  restoreError,
  onStepChange,
  onRestore,
  onClose,
}: {
  revision: EntityRevision;
  entityType: RevisionEntityType;
  currentSnapshot: Snapshot;
  step: DialogStep;
  restoring: boolean;
  restoreError: string | null;
  onStepChange: (step: DialogStep) => void;
  onRestore: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const descriptionId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const cancelRestoreRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useDialog<HTMLDivElement>({
    onClose,
    disabled: restoring,
    autoFocus: false,
    inertBackground: true,
  });
  const fields = useMemo(
    () => snapshotFields(revision.snapshot, currentSnapshot),
    [revision.snapshot, currentSnapshot],
  );
  const attribution = revisionAttribution(t, revision);
  const restoreField = restorableField(entityType);
  const canRestore = canRestoreRevision(entityType, revision.snapshot);
  const restoredFrom =
    revision.restoredFromRevisionId != null ? ` ${t('revisions.restoredFrom', { id: revision.restoredFromRevisionId })}` : '';

  useEffect(() => {
    if (step === 'confirm') cancelRestoreRef.current?.focus();
    else closeRef.current?.focus();
  }, [step]);

  return (
    <div
      className="dialog-backdrop z-50 !items-end !p-0 sm:!place-items-center sm:!p-4"
      onClick={() => !restoring && onClose()}
    >
      <div
        ref={dialogRef}
        className="dialog max-h-[calc(100dvh-0.75rem)] !w-full !max-w-5xl overflow-y-auto !rounded-b-none sm:max-h-[calc(100dvh-2rem)] sm:!rounded-lg"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        aria-busy={restoring || undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="space-y-1">
          <h2 className="dialog-title" id={titleId}>
            {step === 'confirm' ? t('revisions.confirmTitle') : t('revisions.inspectTitle')}
          </h2>
          <p id={descriptionId} className="text-sm text-slate-400">
            {revision.authorshipKnown
              ? (revision.createdAt
                  ? t('revisions.versionByAt', { author: attribution.authorForAria, when: formatDate(revision.createdAt) })
                  : t('revisions.versionBy', { author: attribution.authorForAria })) + restoredFrom
              : `${attribution.primary}.${restoredFrom}`}
            {revision.authorshipKnown && revision.replacedAt
              ? ` ${t('revisions.replacedByAt', { name: revision.replacedByName.trim() || t('revisions.unknown'), when: formatDate(revision.replacedAt) })}.`
              : ''}
          </p>
        </div>

        {step === 'inspect' ? (
          <>
            {fields.length === 0 ? (
              <div className="cf-inset p-4 text-sm text-slate-400">
                {t('revisions.nothingToPreview')}
              </div>
            ) : (
              <div className="space-y-3" aria-label={t('revisions.comparison')}>
                {fields.map((field) => {
                  const selectedMissing = !(field in revision.snapshot);
                  const currentMissing = !(field in currentSnapshot);
                  const changed = snapshotValue(revision.snapshot, field) !== snapshotValue(currentSnapshot, field);
                  const historicalOnly = !isMultiFieldEntity(entityType) && field !== restoreField;
                  const notRecorded = !historicalOnly && selectedMissing;
                  return (
                    <section key={field} className="cf-inset overflow-hidden p-3 sm:p-4" aria-label={fieldLabel(t, entityType, field)}>
                      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm font-bold text-slate-200">{fieldLabel(t, entityType, field)}</p>
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                            historicalOnly || notRecorded
                              ? 'border-slate-400/40 text-slate-300'
                              : changed
                              ? 'border-amber-400/40 text-amber-300'
                              : 'border-emerald-400/35 text-emerald-300'
                          }`}
                        >
                          {historicalOnly
                            ? t('revisions.state.historical')
                            : notRecorded
                              ? t('revisions.state.notRecorded')
                              : changed ? t('revisions.state.changed') : t('revisions.state.unchanged')}
                        </span>
                      </div>
                      {historicalOnly && (
                        <p className="mb-3 text-xs text-slate-400">
                          {t('revisions.historicalHelp')}
                        </p>
                      )}
                      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                        <div className="min-w-0 rounded-md border border-slate-700/70 p-3">
                          <p className="mb-2 text-[11px] font-bold uppercase tracking-wide text-slate-300">{t('revisions.current')}</p>
                          <PreviewValue field={field} value={snapshotValue(currentSnapshot, field)} missing={currentMissing} />
                        </div>
                        <div className="min-w-0 rounded-md border border-[var(--cf-accent)]/35 bg-[var(--cf-accent)]/5 p-3">
                          <p className="mb-2 text-[11px] font-bold uppercase tracking-wide text-violet-300">
                            {t('revisions.selected')}
                          </p>
                          <PreviewValue field={field} value={snapshotValue(revision.snapshot, field)} missing={selectedMissing} />
                        </div>
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
            {restoreError && <ErrorNote message={restoreError} />}
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Btn ghost ref={closeRef} onClick={onClose} className="w-full sm:w-auto">
                {t('revisions.closePreview')}
              </Btn>
              <Btn
                onClick={() => onStepChange('confirm')}
                disabled={!canRestore}
                className="w-full sm:w-auto"
              >
                {t('revisions.restoreThis')}
              </Btn>
            </div>
          </>
        ) : (
          <>
            <div className="space-y-3 text-sm text-slate-300">
              <p>
                {t('revisions.restoring')} <strong>{attribution.primary}</strong>.
              </p>
              <p className="cf-inset p-3">
                {t('revisions.restoreHelp')}
              </p>
              {restoreError && <ErrorNote message={restoreError} />}
            </div>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Btn
                ghost
                ref={cancelRestoreRef}
                onClick={() => onStepChange('inspect')}
                disabled={restoring}
                className="w-full sm:w-auto"
              >
                {t('revisions.cancelRestore')}
              </Btn>
              <Btn danger onClick={onRestore} busy={restoring} className="w-full sm:w-auto">
                {restoring ? t('revisions.restoringNow') : restoreError ? t('revisions.tryAgain') : t('revisions.restore')}
              </Btn>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Reusable prose revision history with full snapshot inspection, a current-versus-selected
 * comparison, and a reversible restore confirmation. The server still owns access control
 * and restore semantics; consumers provide only the live fields needed to explain the diff.
 */
export function RevisionHistoryPanel({
  entityType,
  entityId,
  currentSnapshot,
  expectedUpdatedAt,
  reloadNonce,
  onRestored,
  label: labelProp,
}: {
  entityType: RevisionEntityType;
  entityId: number;
  /** Current restorable fields, keyed the same way as the server snapshot. */
  currentSnapshot: Snapshot;
  /**
   * Entity `updatedAt` last loaded by the parent (issue #513). Sent as the restore
   * optimistic-concurrency guard so an edit that landed after the dialog opened 409s
   * instead of overwriting. Omit only when the parent has no version yet.
   */
  expectedUpdatedAt?: string | null;
  /** Bump to force a refetch after an out-of-band save (e.g. the owning editor saved). */
  reloadNonce?: number;
  /** Called after a successful restore so the parent can reload the live prose. */
  onRestored?: () => void;
  label?: string;
}) {
  const { t } = useTranslation();
  const label = labelProp ?? t('revisions.label');
  const { open, buttonProps, regionProps } = useDisclosure({
    regionLabel: t('revisions.versions', { label }),
  });
  const [revisions, setRevisions] = useState<EntityRevision[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<EntityRevision | null>(null);
  const [dialogStep, setDialogStep] = useState<DialogStep>('inspect');
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    api
      .get<EntityRevision[]>(`${API}/revisions/${entityType}/${entityId}`)
      .then((rows) => {
        if (!cancelled) setRevisions(rows);
      })
      .catch(() => {
        if (!cancelled) setLoadError(t('revisions.loadFailed'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, entityType, entityId, reloadNonce, loadAttempt, t]);

  function inspect(revision: EntityRevision) {
    setSelected(revision);
    setDialogStep('inspect');
    setRestoreError(null);
  }

  function closeDialog() {
    if (restoring) return;
    setSelected(null);
    setDialogStep('inspect');
    setRestoreError(null);
  }

  async function restore() {
    if (!selected || restoring) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      const path =
        expectedUpdatedAt != null && expectedUpdatedAt !== ''
          ? `${API}/revisions/${entityType}/${entityId}/${selected.id}/restore?expectedUpdatedAt=${encodeURIComponent(expectedUpdatedAt)}`
          : `${API}/revisions/${entityType}/${entityId}/${selected.id}/restore`;
      const res = await api.post<{ revisions: EntityRevision[] }>(path);
      if (res?.revisions) setRevisions(res.revisions);
      const restoredLabel = selected.authorshipKnown && selected.createdAt
        ? formatDate(selected.createdAt)
        : selected.replacedAt
          ? formatDate(selected.replacedAt)
          : null;
      setSelected(null);
      setDialogStep('inspect');
      setRestoreError(null);
      setAnnouncement(restoredLabel ? t('revisions.restored', { when: restoredLabel }) : t('revisions.restoredSelected'));
      onRestored?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'STALE_WRITE') {
        // Reload live prose + history, then return to inspect so the dialog matches the
        // refreshed tip instead of staying on a stale confirm step.
        onRestored?.();
        setDialogStep('inspect');
        setRestoreError(
          t('revisions.stale'),
        );
      } else {
        setRestoreError(t('revisions.restoreFailed'));
      }
    } finally {
      setRestoring(false);
    }
  }

  return (
    <Card density="default">
      <button
        type="button"
        className="flex w-full items-center gap-2 text-start text-xs font-bold uppercase tracking-wide text-secondary"
        {...buttonProps}
      >
        <span aria-hidden="true" className="inline-block rtl:-scale-x-100">{open ? '▾' : '▸'}</span>
        <span>{label}</span>
      </button>

      {open && (
        <div {...regionProps} className="mt-3 space-y-3">
          {announcement && (
            <p role="status" className="cf-inset p-3 text-sm text-emerald-300">
              {announcement}
            </p>
          )}
          {loading && revisions.length > 0 && (
            <p role="status" className="text-xs text-slate-400">
              {t('revisions.refreshing')}
            </p>
          )}
          {loadError && <ErrorNote message={loadError} onRetry={() => setLoadAttempt((attempt) => attempt + 1)} />}
          {loading && revisions.length === 0 ? (
            <div role="status" aria-live="polite" className="space-y-2">
              <span className="sr-only">{t('revisions.loading')}</span>
              <Skeleton lines={3} />
            </div>
          ) : loadError && revisions.length === 0 ? null : revisions.length === 0 ? (
            <p className="text-sm text-secondary">{t('revisions.none')}</p>
          ) : (
            <ul className="divide-y divide-slate-800" aria-label={t('revisions.versions', { label })}>
              {revisions.map((revision) => {
                const fields = snapshotFields(revision.snapshot, currentSnapshot);
                const previewField = fields.find((field) => field in revision.snapshot);
                const prior = previewField ? snapshotValue(revision.snapshot, previewField) : '';
                const preview = prior.replace(/\s+/g, ' ').trim().slice(0, 120);
                const attribution = revisionAttribution(t, revision);
                const restoreField = restorableField(entityType);
                const restoreLabel = isMultiFieldEntity(entityType)
                  ? t('revisions.field.charter')
                  : fieldLabel(t, entityType, restoreField);
                const restoreFieldRecorded = canRestoreRevision(entityType, revision.snapshot);
                const unchanged = valuesMatch(entityType, revision.snapshot, currentSnapshot);
                const timeValue = revision.authorshipKnown ? revision.createdAt : revision.replacedAt ?? undefined;
                return (
                  <li key={revision.id} className="flex flex-col gap-2 py-3 first:pt-0 sm:flex-row sm:items-start">
                    <div className="min-w-0 flex-1">
                      <p className="text-xs text-muted">
                        {revision.authorshipKnown ? (
                          <>
                            <span>{attribution.authorForAria}</span>
                            {timeValue ? (
                              <>
                                {' · '}
                                <time dateTime={timeValue} dir="auto">{formatDate(timeValue)}</time>
                              </>
                            ) : null}
                          </>
                        ) : (
                          <span>{attribution.primary}</span>
                        )}
                      </p>
                      <p className="mt-0.5 line-clamp-2 break-words text-[13px] text-slate-400">{preview || t('revisions.empty')}</p>
                      <p
                        className={`mt-1 text-[11px] font-semibold ${
                          !restoreFieldRecorded ? 'text-slate-400' : unchanged ? 'text-emerald-300' : 'text-amber-300'
                        }`}
                      >
                        {!restoreFieldRecorded
                          ? t('revisions.fieldNotRecorded', { field: restoreLabel })
                          : t(unchanged ? 'revisions.fieldMatches' : 'revisions.fieldDiffers', { field: restoreLabel })}
                      </p>
                    </div>
                    <Btn density="xs"
                      ghost
                      className="w-full shrink-0 text-xs sm:w-auto"
                      onClick={() => inspect(revision)}
                      aria-label={t('revisions.previewBy', { author: attribution.authorForAria })}
                    >
                      {t('revisions.preview')}
                    </Btn>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {selected && (
        <RevisionDialog
          revision={selected}
          entityType={entityType}
          currentSnapshot={currentSnapshot}
          step={dialogStep}
          restoring={restoring}
          restoreError={restoreError}
          onStepChange={(step) => {
            setDialogStep(step);
            setRestoreError(null);
          }}
          onRestore={() => void restore()}
          onClose={closeDialog}
        />
      )}
    </Card>
  );
}
