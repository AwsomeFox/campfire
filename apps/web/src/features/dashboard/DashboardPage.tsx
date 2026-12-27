/**
 * Campaign dashboard — the home screen for a campaign.
 *
 * Laid out as the design template's three-pane command deck
 * (`templates/campaign-dashboard/CampaignDashboard.dc.html`): a session/party rail, the world
 * column, and the table rail. See the deck comment below for how the template's fixed-viewport
 * shell maps onto this app's document flow.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { CampaignSummary } from '@campfire/schema';
import { api, API, ApiError, isReadTimeout, isTransientError } from '../../lib/api';
import { useCampaignEvents, type CampaignEventsStatus } from '../../lib/useCampaignEvents';
import { usePollWhileVisible } from '../../lib/usePollWhileVisible';
import { useAuth } from '../../app/auth';
import { useCampaigns } from '../../app/CampaignContext';
import { useCampaignAccessError } from '../../app/useCampaignAccessError';
import { useLiveEncounter } from '../../app/LiveEncounterContext';
import { Card, Skeleton, ErrorNote } from '../../components/ui';
import { StatusHeader } from './StatusHeader';
import { InstallHintBanner } from './InstallHintBanner';
import { OfflinePackBanner } from './OfflinePackBanner';
import { MakeCharacterCard } from './MakeCharacterCard';
import { AddToCampaignCard } from './AddToCampaignCard';
import { RegionMap } from './RegionMap';
import { QuestsCard } from './QuestsCard';
import { NpcGrid } from './NpcGrid';
import { PartyCard } from './PartyCard';
import { SessionLog } from './SessionLog';
import { HandoutsCard } from './HandoutsCard';
import { TableRail } from './TableRail';
import { CampaignOnboardingCard } from './CampaignOnboardingCard';
import { AiDmDashboardActivity } from '../ai-dm/AiDmDashboardActivity';
import { CatchUpPanel } from './CatchUpPanel';
import { BookmarksPanel } from './BookmarksPanel';
import { RecentPanel } from './RecentPanel';
import {
  dashboardCatchUpOptions,
  failureAfterCancel,
  shouldShowSkeletonRetry,
} from './dashboardLoadPolicy';
import { GameIcon } from '../../components/GameIcon';

// Slow fallback poll for summary entities that do not have campaign events yet.
// Scheduling is event-driven (#790) and does not add a second polling path.
const POLL_MS = 5000;

type ScheduleSyncState = 'live' | 'stale' | 'offline';

export default function DashboardPage() {
  const { t } = useTranslation();
  const { campaignId } = useParams<{ campaignId: string }>();
  const id = Number(campaignId);
  const { roleIn, staleIdentity } = useAuth();
  const role = roleIn(id);
  const { refresh: refreshCampaigns } = useCampaigns();
  const { lostAccess, handle: handleAccessError } = useCampaignAccessError();

  // Keep the campaign id beside the projection/failure. React reuses this route
  // component when :campaignId changes; keying state prevents one campaign's
  // last response (including DM-only fields) from flashing in another campaign.
  const [projection, setProjection] = useState<{ campaignId: number; data: CampaignSummary } | null>(null);
  const projectionRef = useRef(projection);
  projectionRef.current = projection;
  const [failure, setFailure] = useState<{ campaignId: number; message: string } | null>(null);
  const [summaryStale, setSummaryStale] = useState(false);
  const [loadPending, setLoadPending] = useState(false);
  const [revalidating, setRevalidating] = useState(false);
  // Distinguishes "mount hasn't kicked off load yet" from "a load finished with
  // nothing to show" so the stranded Retry banner does not flash on first paint.
  const [loadAttempted, setLoadAttempted] = useState(false);
  const loadAbortRef = useRef<AbortController | null>(null);
  const [eventStatus, setEventStatus] = useState<CampaignEventsStatus>('connecting');
  const requestSequence = useRef(0);
  const activeCampaignId = useRef(id);
  activeCampaignId.current = id;

  const summary = projection?.campaignId === id ? projection.data : null;
  const error = failure?.campaignId === id ? failure.message : null;
  const liveEncounter = useLiveEncounter();

  const load = useCallback(async (opts?: { background?: boolean }) => {
    if (opts?.background && loadAbortRef.current) return;

    const requestId = ++requestSequence.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;

    if (opts?.background) {
      setRevalidating(true);
    } else {
      setFailure((current) => (current?.campaignId === id ? null : current));
      setLoadPending(true);
    }

    try {
      const data = await api.get<CampaignSummary>(`${API}/campaigns/${id}/summary`, {
        signal: controller.signal,
      });
      if (requestId !== requestSequence.current || activeCampaignId.current !== id) return;
      // Replace the complete server projection in one state transition. In
      // particular, inProgressSession/nextSession are never field-merged:
      // reschedules replace every detail and cancellation replaces each with null.
      setProjection({ campaignId: id, data });
      setSummaryStale(false);
      // Background catch-up/poll never clears failure up-front; drop a prior
      // error banner once we have a fresh projection (SSE recovery self-heals).
      setFailure((current) => (current?.campaignId === id ? null : current));
      // Keep the sidebar/topbar/Home tiles in sync — StatusHeader can rename the
      // campaign from here, and CampaignContext is the shared source for its name.
      void refreshCampaigns();
    } catch (err) {
      if (controller.signal.aborted) return;
      if (requestId !== requestSequence.current || activeCampaignId.current !== id) return;
      if (!handleAccessError(err)) {
        const hasProjection = projectionRef.current?.campaignId === id;
        const timedOut = isReadTimeout(err);
        const transient = isTransientError(err);
        if (hasProjection && (timedOut || transient)) {
          setSummaryStale(true);
          setFailure(null);
          // One background revalidation after surfacing last-known data (#581).
          if (!opts?.background) {
            setTimeout(() => void load({ background: true }), 0);
          }
          return;
        }
        setFailure({
          campaignId: id,
          message: err instanceof ApiError ? err.message : t('dashboard.loadFailed'),
        });
        if (hasProjection) setSummaryStale(true);
      }
    } finally {
      setLoadAttempted(true);
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
        setLoadPending(false);
        setRevalidating(false);
      }
    }
  }, [id, refreshCampaigns, handleAccessError, t]);

  const cancelLoad = useCallback(() => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    setLoadPending(false);
    setRevalidating(false);
    setLoadAttempted(true);
    // Cancel with no projection used to leave bare skeletons and no Retry.
    if (projectionRef.current?.campaignId !== activeCampaignId.current) {
      setFailure(failureAfterCancel(activeCampaignId.current, t));
    }
  }, [t]);

  useEffect(() => {
    if (Number.isFinite(id)) {
      setEventStatus('connecting');
      setSummaryStale(false);
      setLoadAttempted(false);
      void load();
    }
    return () => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, [id, load]);

  // Keep the summary live while the tab is open (issue #113): the quest/party/notes
  // cards have no SSE event, so poll them ~5s and pause when the tab is hidden.
  usePollWhileVisible(() => void load({ background: true }), POLL_MS, Number.isFinite(id));

  // One campaign stream invalidates each affected authoritative read. Scheduling
  // events refetch the whole dashboard projection; this is also the reconnect
  // catch-up path for anything changed while this tab was offline (#790).
  // Catch-up MUST be background: foreground load() aborts the in-flight first
  // summary and can leave Home on skeletons forever when the SSE stream flaps.
  useCampaignEvents(Number.isFinite(id) ? id : undefined, {
    onEvent: useCallback((event) => {
      if (event.type === 'schedule.updated') {
        void load(dashboardCatchUpOptions());
      }
    }, [load]),
    onReconnect: useCallback(() => {
      void load(dashboardCatchUpOptions());
    }, [load]),
    onStreamRecovery: useCallback(() => {
      void load(dashboardCatchUpOptions());
    }, [load]),
    onStatusChange: useCallback((status: CampaignEventsStatus) => setEventStatus(status), []),
  });

  const scheduleSync: ScheduleSyncState = staleIdentity || eventStatus === 'offline'
    ? 'offline'
    : summaryStale || eventStatus === 'reconnecting' || eventStatus === 'stopped'
      ? 'stale'
      : 'live';

  if (!Number.isFinite(id)) {
    return (
      <div className="max-w-7xl cf-page">
        <ErrorNote message={t('common.noCampaign')} />
      </div>
    );
  }

  if (lostAccess) {
    return (
      <div className="max-w-7xl cf-page">
        <Card className="text-center space-y-2">
          <p className="flex justify-center text-[var(--color-neutral-400)]"><GameIcon slug="padlock" size={28} reserveSpace /></p>
          <p className="font-bold text-white">{t('nav.lostAccessTitle')}</p>
          <Link to="/" className="btn btn-primary" style={{ display: 'inline-flex', marginTop: 4 }}>
            {t('nav.backToCampaigns')}
          </Link>
        </Card>
      </div>
    );
  }

  if (!summary && !error) {
    const stranded = shouldShowSkeletonRetry({
      hasSummary: false,
      error,
      loadPending,
      loadAttempted,
    });
    return (
      <div className="max-w-7xl cf-page space-y-5">
        {loadPending && (
          <div role="status" className="cf-inset text-sm text-[var(--color-neutral-400)] flex items-center justify-between gap-3">
            <span>{t('dashboard.loading')}</span>
            <button
              type="button"
              onClick={cancelLoad}
              className="font-semibold text-[var(--color-neutral-500)] hover:underline shrink-0"
            >
              {t('common.cancel')}
            </button>
          </div>
        )}
        {stranded && (
          <div role="status" className="cf-inset text-sm text-[var(--color-neutral-400)] flex items-center justify-between gap-3">
            <span>{t('dashboard.notLoaded')}</span>
            <button
              type="button"
              onClick={() => void load()}
              className="font-semibold text-[var(--cf-accent)] hover:underline shrink-0"
            >
              {t('common.retry')}
            </button>
          </div>
        )}
        <Card>
          <Skeleton lines={3} />
        </Card>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-7 space-y-5">
            <Card>
              <Skeleton lines={5} />
            </Card>
            <Card>
              <Skeleton lines={5} />
            </Card>
          </div>
          <div className="lg:col-span-5 space-y-5">
            <Card>
              <Skeleton lines={4} />
            </Card>
          </div>
        </div>
      </div>
    );
  }

  if (error && !summary) {
    return (
      <div className="max-w-7xl cf-page">
        <ErrorNote message={error} onRetry={() => void load()} pending={loadPending} />
      </div>
    );
  }

  if (!summary) return null;

  const hasMapPanel = summary.campaign.mapAttachmentId != null || summary.locations.length > 0;
  const hasWorld = hasMapPanel || summary.quests.length > 0 || summary.npcs.length > 0;

  return (
    <div className="reading-surface max-w-7xl cf-page pb-20 md:pb-10" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {error && <ErrorNote message={error} onRetry={() => void load()} pending={loadPending} />}
      {(loadPending || revalidating) && (
        <div role="status" className="cf-inset text-sm text-[var(--color-neutral-400)] flex items-center justify-between gap-3">
          <span>{revalidating && !loadPending ? t('dashboard.refreshingBackground') : t('dashboard.refreshing')}</span>
          <button
            type="button"
            onClick={cancelLoad}
            className="font-semibold text-[var(--color-neutral-500)] hover:underline shrink-0"
          >
            {t('common.cancel')}
          </button>
        </div>
      )}
      {summaryStale && !error && (
        <div role="status" className="cf-inset text-sm text-[var(--color-neutral-400)] flex items-center justify-between gap-3">
          <span>{t('dashboard.lastKnown')}</span>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loadPending || revalidating}
            className="font-semibold text-[var(--cf-accent)] hover:underline shrink-0 disabled:opacity-60"
          >
            {t('common.retry')}
          </button>
        </div>
      )}

      <StatusHeader campaignId={id} summary={summary} role={role} onChange={() => void load()} liveEncounter={liveEncounter} />

      {/* AI-DM live-state relay (#344) — presence + last-action line for everyone, plus
          a DM-only "review it" nudge the instant the AI files a proposal. Renders nothing
          when the seat isn't in Driver mode. */}
      <AiDmDashboardActivity campaignId={id} isDm={role === 'dm'} />

      {/* A player who cannot play yet needs this before the news (#2270). It also has to sit
          above the catch-up list because that list loads later and would push the button
          down, and a new member's list goes back to the last session. */}
      <MakeCharacterCard campaignId={id} characters={summary.characters} />

      {/* What CHANGED comes before what the app would like you to set up.
          The setup card used to stack above this, so a returning DM met it before the first
          line of their own content. It can be skipped and is not urgent; the catch-up list is
          the reason the page was opened. */}
      <CatchUpPanel key={id} campaignId={id} />

      {/* Not the same key as its neighbour above: React then leaves copies of that list behind. */}
      <CampaignOnboardingCard key={`setup-${id}`} campaignId={id} summary={summary} onChange={load} />

      {/*
        Three-pane command deck from the design template
        `templates/campaign-dashboard/CampaignDashboard.dc.html`: session rail | world | table rail.

        The template is a `position:fixed` full-viewport shell with its own scroll panes. Here it
        becomes a sticky-rail grid inside the app's normal document flow, the same mapping the
        character sheet's play surface uses — the app has a header, a sidebar and a print path
        that a fixed shell would fight.

        The panes appear as the width to hold them does: the left rail at xl, the talk rail at
        2xl. Below that everything stacks, left rail first — next session, party and handouts are
        what a table checks before anything else, and that is also the print order.

        A panel with nothing in it is not drawn, so a pane can be empty. It then gives its width
        to the others, which is why this is a flex row and not a grid with fixed columns.
      */}
      <div className="cf-dashboard-deck flex flex-col gap-4 min-w-0 xl:flex-row xl:flex-wrap xl:items-start 2xl:flex-nowrap">
        <aside
          className={`cf-dashboard-rail min-w-0 space-y-4 empty:hidden xl:basis-[17rem] xl:shrink-0 ${hasWorld ? '' : 'xl:grow'}`}
          aria-label={t('dashboard.sessionAndParty')}
          data-testid="dashboard-session-rail"
        >
          <SessionLog
            campaignId={id}
            sessions={summary.sessions}
            inProgressSession={summary.inProgressSession}
            nextSession={summary.nextSession}
            scheduleSync={scheduleSync}
            role={role}
          />
          <PartyCard campaignId={id} characters={summary.party} accessibleCharacterIds={new Set(summary.characters.map((character) => character.id))} />
          <AddToCampaignCard campaignId={id} summary={summary} />
          <HandoutsCard campaignId={id} />
          <BookmarksPanel campaignId={id} />
          <RecentPanel campaignId={id} />
        </aside>

        {/* The world column. `auto-fit` rather than a fixed split: the map holds its shape at any
            width, so quests ride beside it when there is room and beneath it when there is not,
            without a second breakpoint to keep in step with the outer grid.

            `min(20rem,100%)` rather than a bare `20rem`: a 320px phone minus the page's own
            padding leaves less than 20rem, and a bare track floor cannot shrink below it — the
            column then pushes the document wider than the viewport and the whole page scrolls
            sideways. The `min()` lets the track give way at exactly the point it stops fitting. */}
        {hasWorld && (
          <div className="min-w-0 xl:flex-1 grid gap-4 items-start [grid-template-columns:repeat(auto-fit,minmax(min(20rem,100%),1fr))]">
            {hasMapPanel && (
              <RegionMap onHome campaignId={id} campaign={summary.campaign} locations={summary.locations} onChange={load} />
            )}
            <div className={hasMapPanel ? 'min-w-0 flex flex-col gap-4 empty:hidden' : 'contents'}>
              <QuestsCard campaignId={id} quests={summary.quests} onChange={load} />
              <NpcGrid campaignId={id} npcs={summary.npcs} />
            </div>
          </div>
        )}

        <aside
          className="cf-dashboard-rail min-w-0 xl:basis-full 2xl:basis-[20rem] 2xl:shrink-0"
          aria-label={t('dashboard.rail.label')}
          data-testid="dashboard-table-rail"
        >
          <TableRail
            campaignId={id}
            openInboxCount={summary.openInboxCount}
            characters={summary.characters}
            isDm={role === 'dm'}
          />
        </aside>
      </div>

      <InstallHintBanner />
      <OfflinePackBanner campaignId={id} />

      <p className="reading-supporting text-secondary pb-4">
        {t('dashboard.roleNote')}
      </p>
    </div>
  );
}
