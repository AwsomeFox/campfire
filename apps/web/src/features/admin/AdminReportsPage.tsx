/**
 * /admin/reports — reports a campaign's own DMs can't handle, because one is about a DM
 * or because someone passed it on.
 *
 * The list is metadata only. What was said is loaded for one report at a time, after the
 * admin writes down why they need it; the server logs that reason. Nothing here is loaded
 * ahead of that step, and closing a report means giving a reason again.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ModerationIncidentExport, ModerationReport, ModerationReportPage, ModerationResolution } from '@campfire/schema';
import { api, API, ApiError, translateApiError } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import { Btn, Card, Dialog, EmptyState, ErrorNote, Skeleton } from '../../components/ui';
import { Field } from '../../components/Field';
import { useAnnounce } from '../../components/Announcer';
import { GameIcon } from '../../components/GameIcon';
import { UI_ICON_SIZE } from '../../lib/uiIcons';
import { EvidenceDetails, ResolveDialog } from '../moderation/ModerationQueuePage';
import { reasonKey, targetLabel } from '../moderation/moderationQueueState';
import { RequireServerAdmin } from './RequireServerAdmin';

/** Mirrors the server's own minimum, which stays the one that counts. */
const MIN_REASON_LENGTH = 10;

function WaitingReports() {
  const { t } = useTranslation();
  const announce = useAnnounce();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [page, setPage] = useState<ModerationReportPage | null>(null);
  const [rows, setRows] = useState<ModerationReport[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<ModerationReport | null>(null);
  const [opened, setOpened] = useState<ModerationIncidentExport | null>(null);
  const [settling, setSettling] = useState<ModerationReport | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (cursor?: string) => {
      setError(null);
      try {
        const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
        const res = await api.get<ModerationReportPage>(`${API}/admin/moderation/reports${query}`);
        setPage(res);
        setRows((prev) => (cursor ? [...prev, ...res.items] : res.items));
      } catch (err) {
        setError(translateApiError(err, t, { fallbackKey: 'moderation.adminLoadFailed' }));
      }
    },
    [t],
  );

  useEffect(() => {
    void load();
  }, [load]);

  async function settle(report: ModerationReport, resolution: ModerationResolution, note: string) {
    setBusy(true);
    setError(null);
    try {
      await api.post(`${API}/admin/moderation/reports/${report.id}/resolve`, { action: 'resolve', resolution, note });
      setRows((prev) => prev.filter((row) => row.id !== report.id));
      setOpened(null);
      announce(t('moderation.adminSettled'));
      // The button that had focus is gone with its report.
      requestAnimationFrame(() => headingRef.current?.focus());
    } catch (err) {
      if (err instanceof ApiError && err.code === 'REPORT_ALREADY_SETTLED') {
        setOpened(null);
        await load();
        requestAnimationFrame(() => headingRef.current?.focus());
      }
      setError(translateApiError(err, t, { fallbackKey: 'moderation.actionFailed' }));
    } finally {
      setBusy(false);
      setSettling(null);
    }
  }

  return (
    <div className="max-w-4xl mx-auto px-4 mt-5 space-y-5 pb-20 md:pb-10">
      <div>
        <h1 ref={headingRef} tabIndex={-1} className="flex items-center gap-2 text-xl font-extrabold text-white">
          <GameIcon slug="scales" size={UI_ICON_SIZE.md} /> {t('moderation.adminTitle')}
        </h1>
        <p className="text-xs text-secondary">{t('moderation.adminSubtitle')}</p>
      </div>

      {error && <ErrorNote message={error} onRetry={() => void load()} />}

      {page === null ? (
        !error && <Card><Skeleton lines={4} /></Card>
      ) : rows.length === 0 && !page.hasMore ? (
        <EmptyState icon="scales" title={t('moderation.adminEmpty')} hint={t('moderation.adminEmptyHint')} />
      ) : (
        <ul className="space-y-3">
          {rows.map((report) => {
            const incident = opened?.report.id === report.id ? opened : null;
            const titleId = `waiting-report-${report.id}`;
            return (
              <li key={report.id}>
                <Card className="space-y-3">
                  <h2 id={titleId} className="break-words text-sm font-bold text-white">
                    {t(reasonKey(report.reason))} · {report.campaignName || t('moderation.adminCampaignFallback', { id: report.campaignId })}
                  </h2>
                  <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 text-xs">
                    {[
                      [t('moderation.colTarget'), targetLabel(report, t)],
                      [t('moderation.colSubject'), report.subjectName || report.subjectUserId || t('moderation.unknownMember')],
                      [t('moderation.colReporter'), report.reporterName || report.reporterUserId],
                      [t('moderation.colFiled'), formatDateTime(report.createdAt)],
                    ].map(([label, value]) => (
                      <div key={label} className="min-w-0">
                        <dt className="text-secondary">{label}</dt>
                        <dd className="break-words">{value}</dd>
                      </div>
                    ))}
                  </dl>
                  {/* One button for both, so focus is still on it when the dialog closes and
                      what was opened comes right after it. */}
                  <Btn
                    ghost={incident !== null}
                    aria-expanded={incident !== null}
                    aria-describedby={titleId}
                    onClick={() => (incident ? setOpened(null) : setAsking(report))}
                  >
                    {t(incident ? 'moderation.adminClose' : 'moderation.adminOpen')}
                  </Btn>
                  {incident && (
                    <>
                      {incident.report.details && (
                        <div>
                          <h3 className="text-xs font-bold uppercase tracking-wide text-secondary">{t('moderation.adminDetails')}</h3>
                          <p className="whitespace-pre-wrap break-words text-sm">{incident.report.details}</p>
                        </div>
                      )}
                      <EvidenceDetails evidence={incident.evidence} />
                      {incident.additionalEvidence.length > 0 && (
                        <>
                          <p className="text-xs text-secondary">{t('moderation.adminLaterCopies')}</p>
                          {incident.additionalEvidence.map((evidence) => <EvidenceDetails key={evidence.id} evidence={evidence} />)}
                        </>
                      )}
                      <Btn aria-describedby={titleId} onClick={() => setSettling(report)}>
                        {t('moderation.adminSettle')}
                      </Btn>
                    </>
                  )}
                </Card>
              </li>
            );
          })}
        </ul>
      )}
      {page?.hasMore && page.nextCursor && (
        <Btn ghost onClick={() => void load(page.nextCursor ?? undefined)}>
          {t('moderation.loadMore')}
        </Btn>
      )}

      {asking && (
        <OpenReportDialog
          report={asking}
          onCancel={() => setAsking(null)}
          onOpened={(incident) => {
            setOpened(incident);
            setAsking(null);
            announce(t('moderation.adminOpened'));
          }}
        />
      )}
      {settling && (
        <ResolveDialog
          report={settling}
          busy={busy}
          intro={t('moderation.adminSettleIntro')}
          onCancel={() => setSettling(null)}
          onConfirm={(resolution, note) => settle(settling, resolution, note)}
        />
      )}
    </div>
  );
}

function OpenReportDialog({
  report,
  onCancel,
  onOpened,
}: {
  report: ModerationReport;
  onCancel: () => void;
  onOpened: (incident: ModerationIncidentExport) => void;
}) {
  const { t } = useTranslation();
  const [justification, setJustification] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open() {
    setBusy(true);
    setError(null);
    try {
      onOpened(
        await api.post<ModerationIncidentExport>(`${API}/admin/moderation/reports/${report.id}/break-glass`, {
          justification: justification.trim(),
        }),
      );
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'moderation.evidenceFailed' }));
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={t('moderation.adminOpenTitle')}
      titleId={`open-report-${report.id}-title`}
      onBackdropClick={busy ? undefined : onCancel}
      actions={
        <>
          <Btn ghost onClick={onCancel} disabled={busy}>
            {t('moderation.reportCancel')}
          </Btn>
          <Btn onClick={() => void open()} disabled={busy || justification.trim().length < MIN_REASON_LENGTH}>
            {t('moderation.adminOpen')}
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-xs text-secondary">{t('moderation.adminOpenIntro')}</p>
        {error && <ErrorNote message={error} />}
        <Field
          idPrefix={`open-report-${report.id}`}
          name="justification"
          as="textarea"
          label={t('moderation.adminReason')}
          help={t('moderation.adminReasonHelp')}
          value={justification}
          onChange={(e) => setJustification(e.target.value)}
          maxLength={2000}
          required
        />
      </div>
    </Dialog>
  );
}

export default function AdminReportsPage() {
  return (
    <RequireServerAdmin>
      <WaitingReports />
    </RequireServerAdmin>
  );
}
