/**
 * AI-DM Table page (issue #339) — the player-facing surface where a Driver-mode
 * session with the AI DM is actually played.
 *
 * It composes the #338 foundation rather than re-deriving it:
 *   - lib/useAiDmStream          — the SSE narration/signal stream.
 *   - features/ai-dm/transcript  — the pure reducer + localStorage persistence that
 *                                  turns stream events (+ this client's own echoes)
 *                                  into the running transcript every player watches.
 *   - features/ai-dm/toolActivity — the tool-event → query-invalidation + chip map, so
 *                                  the tracker / party / map / proposal queue reconcile
 *                                  live off the AI's actions.
 *   - lib/query (useAiDmSeat / useAiDmSession / invalidateAiDm) — the thin server truth.
 *
 * Flow: the SSE stream folds into a `useReducer(transcriptReducer)`; a `turn.start`
 * opens a DM bubble that `narration.delta` fills token-by-token and `turn.end` closes
 * with a meta row. Between `turn.start` and `turn.end` the composer is locked
 * TABLE-WIDE — every client sees the same events, so every composer locks together.
 * Submitting a player action POSTs to /ai-dm/message (speaker-prefixed per #317) and
 * echoes locally; the AI's reply streams back in.
 *
 * The controls (pause, take over, the box to write in, …) are `AiControls.tsx`, which the panel on
 * the fight page has as well.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AI_COST_BASIS_UNKNOWN,
  AI_DM_TRANSCRIPT_LIST_MAX_LIMIT,
  type AiDmReadiness,
  type AiDmTranscriptPage,
  type Encounter,
  type EncounterWithCombatants,
  type Role,
} from '@campfire/schema';
import { api, API, ApiError } from '../../lib/api';
import { formatNumber } from '../../lib/format';
import { useAuth } from '../../app/auth';
import { GameIcon } from '../../components/GameIcon';
import { PageTitle } from '../../components/PageTitle';
import {
  queryKeys,
  useAiDmSeat,
  useAiDmSession,
  invalidateAiDm,
  invalidateEncounter,
  invalidateAiDmToolConfirmations,
  invalidateAiDmTurn,
  type AiDmSession,
} from '../../lib/query';
import { useCampaignEvents } from '../../lib/useCampaignEvents';
import {
  AiBar, AiComposer, AiMore, AiPhaseNote, AiProblems, AiRememberSwitch, AiScene, AiSceneField, AiTools, AiUndoMessage, AiWaiting,
} from './AiControls';
import { AiNarration } from './AiNarration';
import { turnName, useAiControls } from './useAiControls';
import { ApprovalSwitch, useApprovalSwitch } from './ApprovalSwitch';
import { aiRunsGame } from './aiRunsGame';
import {
  transcriptReducer,
  catchUpSeq,
  clearTranscript,
  loadTranscript,
  saveTranscript,
  emptyTranscript,
} from './transcript';
import { invalidateForToolEvent } from './toolActivity';
import { usePendingHydrate } from './usePendingHydrate';
import { NARRATION_VISUAL_TRANSCRIPT, noStoryNews, noteLiveLine, noteStoryRead } from './narrationAccessibility';
import {
  followAfterScroll,
  readingPlace,
  returnToPlace,
  unreadAfterFeedGrowth,
  type FeedFollow,
  type ReadingPlace,
} from './feedScrollFollow';
import { AiSetupChecklist, AiGateExplainer, AiTransparencyNote } from './AiSetupChecklist';
import { GroundingPanel } from './GroundingPanel';
import { CheckRequestPanel } from '../encounters/CheckRequests';
import { TranscriptRow } from './AiDmTranscriptUi';
import { Btn, Card, EmptyState, ErrorNote, Skeleton } from '../../components/ui';
import { formatUsdRangeValue } from './costEstimate';
import { CostDisclosure } from './CostDisclosure';
import { useAiTableLayout } from './useAiTableLayout';
import { UI_ICON_SIZE } from '../../lib/uiIcons';

/** So long the button stays after a tap: a late click, or a second tap, must not press what is under it. */
const JUMP_STAYS_AFTER_TAP_MS = 700;
/** A swipe that still rolls when the button is pressed has stopped by then. */
const SWIPE_ROLLS_MS = 5000;

export default function AiTablePage() {
  const { me, roleIn, isAdmin } = useAuth();
  const campaignId = Number(useParams().campaignId);
  const role = roleIn(campaignId);
  // Each person, role and campaign gets a table of its own.
  return <AiTable key={`${me?.user.id}:${role}:${campaignId}`} campaignId={campaignId} role={role} isAdmin={isAdmin} />;
}

function AiTable({ campaignId, role, isAdmin }: { campaignId: number; role: Role | null; isAdmin: boolean }) {
  const { t } = useTranslation();
  const { me, ready: authReady } = useAuth();
  const queryClient = useQueryClient();

  const isDm = role === 'dm';
  const canCompose = role === 'dm' || role === 'player';

  const seatQuery = useAiDmSeat(campaignId);
  const seat = seatQuery.data;
  const isDriver = seat?.mode === 'driver';

  const sessionQuery = useAiDmSession(campaignId);
  const session = sessionQuery.data;
  const approval = useApprovalSwitch(campaignId);
  const readinessQuery = useQuery({
    queryKey: queryKeys.aiDmReadiness(campaignId),
    queryFn: () => api.get<AiDmReadiness>(`${API}/campaigns/${campaignId}/ai-dm/readiness`),
    enabled: isDriver && isDm,
  });
  const readiness = readinessQuery.data ?? null;
  // #1065 — null here means "no price on file", which is a rendered sentence, not a blank.
  const runCostUsd = formatUsdRangeValue(readiness?.estimatedCost.estimatedUsdRange ?? null);

  // The transcript VIEW MODEL (see transcript.ts). The authoritative log lives on the
  // server since #572; localStorage is only a paint cache so a reload has something on
  // screen before the first page lands, and is reconciled away by `eventId` as soon as it
  // does.
  //
  // #573: the reducer starts EMPTY. It used to hydrate in its lazy initializer, which runs
  // on the FIRST render — before `/me` has resolved — so it could not know whose cache it
  // was reading, and a slow auth check painted the previous account's table. Hydration now
  // happens in the identity-gated effect below, one commit later. That is the deliberate
  // trade: a frame of empty transcript instead of a frame of somebody else's.
  const [transcript, dispatch] = useReducer(transcriptReducer, emptyTranscript);

  /**
   * The shared hydrate/identity latch (#572, #573). `viewerId` is null until `/me` has
   * resolved, and every transcript storage entry point is a no-op for a null viewer — so
   * "never hydrate before identity is established" needs no separate flag here.
   */
  const pendingHydrate = usePendingHydrate({ ready: authReady, userId: me?.user.id ?? null });
  const viewerId = pendingHydrate.viewerId;
  /**
   * Reconnect watermark (#572): the highest authoritative `seq` this client has folded in.
   * Held in a ref as well as state so the SSE `onReconnect` callback — which is captured
   * once and must not re-subscribe the stream on every new event — always reads the
   * CURRENT value when it asks the server for "everything after N".
   */
  const lastSeqRef = useRef(0);
  useEffect(() => {
    lastSeqRef.current = catchUpSeq(transcript);
  }, [transcript]);

  // `streaming` is the table-wide composer lock: true between turn.start and turn.end.
  // It is driven purely by SSE events, so every client's composer locks in lockstep.
  const [streaming, setStreaming] = useState(false);

  // Live-encounter strip: the running encounter this table sits beside (design point 4).
  const encountersQuery = useQuery({
    queryKey: queryKeys.campaignEncounters(campaignId),
    queryFn: () => api.get<Encounter[]>(`${API}/campaigns/${campaignId}/encounters`),
    enabled: isDriver,
    // #2309: someone coming back from the fight page must not see the state they left.
    staleTime: 0,
    // A hidden fight sends no events, so ask. Only a DM ever has one in this list.
    refetchInterval: (query) => query.state.data?.some((e) => e.hidden && e.status !== 'ended') ? 5_000 : false,
  });
  const activeEncounter = encountersQuery.data?.find((e) => e.status === 'running');
  // The way back to the fight someone came from, which may not have started yet. Looked up in the
  // list this member may read, so it can never name a fight they cannot open.
  const fromEncounterId = (useLocation().state as { fromEncounterId?: number } | null)?.fromEncounterId;
  const fromEncounter = encountersQuery.data?.find((e) => e.id === fromEncounterId);
  const fightLinks = [...new Set([fromEncounter, activeEncounter])].filter((e) => e !== undefined);
  const activeEncounterId = activeEncounter?.id;

  // Detail of the running encounter, only to name whose turn it is in the placeholder.
  const activeEncounterQuery = useQuery({
    queryKey: activeEncounterId !== undefined ? queryKeys.encounter(activeEncounterId) : ['encounter', 'disabled'],
    queryFn: () => api.get<EncounterWithCombatants>(`${API}/encounters/${activeEncounterId}`),
    enabled: activeEncounterId !== undefined,
    staleTime: 0,
    refetchInterval: activeEncounter?.hidden ? 5_000 : false,
  });
  /** Whose turn it is, and whether there is a fight at all, as the server has it now. */
  const refetchFight = (encounterId = activeEncounterId) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.campaignEncounters(campaignId) });
    if (encounterId !== undefined) invalidateEncounter(queryClient, encounterId);
  };
  const currentCombatantName = turnName(activeEncounterQuery.data);

  /**
   * Which (viewer, campaign) the reducer state currently holds. Starts as "nobody" —
   * unlike before #573 the reducer no longer hydrates in its initializer — and is
   * re-pointed by the load effect below. Needed because an account switch reuses
   * this component instance (another campaign gets a new one, see router.tsx), so for one
   * render `viewerId` is already the NEW owner while `transcript` still holds the OLD one's
   * entries.
   */
  const transcriptOwnerRef = useRef<string>('');
  const transcriptOwnerKey = `${viewerId ?? ''}:${campaignId ?? ''}`;

  // Persist the transcript cache on every change (bounded inside saveTranscript, and a
  // no-op unless this viewer opted into remembering transcripts on this device).
  useEffect(() => {
    // Never write one owner's entries under another's key. This effect is declared BEFORE
    // the load/reset effect, so on the switch render it would otherwise persist the
    // previous table's transcript to the new key — which the reset would then read
    // straight back, laundering the leak through localStorage. With `viewerId` in the key
    // that leak would cross ACCOUNTS, not just campaigns.
    if (viewerId === null) return;
    if (transcriptOwnerRef.current !== transcriptOwnerKey) return;
    saveTranscript(viewerId, campaignId, transcript);
  }, [campaignId, viewerId, transcriptOwnerKey, transcript]);

  /**
   * Load the AUTHORITATIVE transcript (#572) — the fix for late join, reload and reconnect.
   * Before this, a player who joined mid-session had no server transcript to page through
   * and seeded from `scene` + `lastNarration` behind a "joined mid-session" divider, so no
   * two browsers at the table agreed on what had happened.
   *
   * Fetches the newest page on mount, then gap-fills from the watermark on every later
   * pass — so the same code path serves the first load AND a reconnect. Failure is soft
   * once the story is here: the live stream still works, the client just keeps whatever
   * scrollback it had. Until then the page says so (#2485).
   */
  const [storyRead, setStoryRead] = useState<'loading' | 'ready' | 'failed' | 'retrying'>('loading');
  // What a story brings is old to a screen reader, except the lines known to be new.
  const storyLoadedRef = useRef(false);
  const storyNewsRef = useRef(noStoryNews());
  const fetchTranscript = useCallback(
    async (after?: number) => {
      let watermark = after;
      // A long disconnect can leave more missed events than one page holds. Walk forward
      // until the server says there is nothing left — a partial catch-up would silently
      // reintroduce exactly the gap #572 exists to close. Bounded so a pathological
      // response can never spin the page.
      for (let page = 0; page < 20; page += 1) {
        try {
          const res = await api.get<AiDmTranscriptPage>(
            `${API}/campaigns/${campaignId}/ai-dm/transcript?limit=${AI_DM_TRANSCRIPT_LIST_MAX_LIMIT}` +
              (watermark ? `&after=${watermark}` : ''),
          );
          // Another table was opened while this answer was on its way.
          if (transcriptOwnerRef.current !== transcriptOwnerKey) return;
          if (!storyLoadedRef.current) noteStoryRead(storyNewsRef.current, res.items);
          if (res.items.length > 0) dispatch({ type: 'serverEvents', events: res.items });
          if (watermark === undefined) {
            storyLoadedRef.current = true;
            setStoryRead('ready');
          }
          const last = res.items[res.items.length - 1];
          // Only forward (gap-fill) paging continues here; the initial load renders the
          // newest page and older scrollback is paged by `nextCursor` on demand.
          if (watermark === undefined || !res.hasMore || !last) return;
          watermark = last.seq;
        } catch (err) {
          if (transcriptOwnerRef.current !== transcriptOwnerKey) return;
          // #573: membership removal and campaign deletion are SERVER-side events with no
          // push channel of their own — they surface as the next read being refused. A 403
          // ("not a member of this campaign") or a 404 (campaign gone) means this viewer
          // may no longer see this table's history, so drop the local copy rather than
          // leaving it repainting from cache. BOTH scopes go: the activity provider caches
          // the same campaign under its own key and reconciles independently. Any other
          // failure is soft — the live stream still carries the table and the client keeps
          // whatever scrollback it had.
          const gone = err instanceof ApiError && (err.status === 403 || err.status === 404);
          setStoryRead((was) => (was === 'ready' && !gone ? was : 'failed'));
          if (gone) {
            clearTranscript(viewerId, campaignId);
            clearTranscript(viewerId, campaignId, 'activity');
            dispatch({ type: 'reset' });
            dispatch({ type: 'authoritative' });
            storyLoadedRef.current = false;
            storyNewsRef.current = noStoryNews();
          }
          return;
        }
      }
    },
    [campaignId, viewerId, transcriptOwnerKey],
  );
  const retryStory = () => {
    setStoryRead('retrying');
    return fetchTranscript();
  };

  const transcriptLoadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!isDriver) return;
    // #573: no hydrate, no fetch, no seed until `/me` has established who is looking.
    if (pendingHydrate.identityPending || viewerId === null) return;
    if (transcriptLoadedFor.current === transcriptOwnerKey) return;
    transcriptLoadedFor.current = transcriptOwnerKey;
    setStoryRead('loading');
    // Another account in the same page: without this reset, the previous account's entries
    // survive, the authoritative events MERGE into them, and the save effect then persists
    // them under the new account's cache key. (Another campaign gets a page of its own, see
    // router.tsx.)
    // Runs on the FIRST established owner as well as on every switch, because since #573
    // the reducer no longer hydrates in its lazy initializer — this effect is the only
    // thing that ever loads the cache, and it cannot run before `/me` has answered.
    lastSeqRef.current = 0;
    storyLoadedRef.current = false;
    storyNewsRef.current = noStoryNews();
    dispatch({ type: 'hydrate', state: loadTranscript(viewerId, campaignId) });
    seededRef.current = false;
    // The seed effect runs LATER IN THIS SAME COMMIT and would still see the previous
    // owner's entries — its `entries.length > 0` branch would latch `seededRef` back
    // to true, and the new table (whose own transcript is empty) would then never seed
    // its scene / lastNarration join context at all. Skip that one stale pass.
    pendingHydrate.mark();
    transcriptOwnerRef.current = transcriptOwnerKey;
    // Opt this surface into authoritative mode BEFORE the first fetch: from here on the
    // durable `transcript` frames are the transcript, and the thin signal frames that now
    // have durable counterparts are ignored so nothing renders twice.
    dispatch({ type: 'authoritative' });
    void fetchTranscript();
  }, [
    campaignId,
    isDriver,
    fetchTranscript,
    viewerId,
    transcriptOwnerKey,
    pendingHydrate.identityPending,
  ]);

  // Seed a fresh transcript (empty localStorage) from thin session state so a brand-new
  // browser drops in behind a "joined mid-session" divider showing scene + last narration.
  const seededRef = useRef(false);
  useEffect(() => {
    // A campaign switch queued a hydrate this commit cannot see yet; every branch below
    // reads `transcript.entries`, so this pass's view belongs to the PREVIOUS table.
    if (pendingHydrate.consume()) return;
    if (transcript.entries.length > 0) {
      // Hydrated history (or seed applied on the previous commit): no further seed.
      if (!seededRef.current) seededRef.current = true;
      return;
    }
    if (seededRef.current) return;
    // Do NOT set seededRef — a later seat switch into driver with an empty
    // transcript must still run session join-context seeding (#1077 recovery).
    if (!isDriver) return;
    // #572: never seed a "joined mid-session" placeholder before the AUTHORITATIVE
    // transcript has answered, also when it could not at first. The placeholder existed only
    // because there was no server transcript to page through; seeding over one would duplicate
    // the last narration and give this browser a transcript nobody else has.
    if (storyRead !== 'ready') return;
    if (!sessionQuery.isFetched) return;
    if (session?.scene || session?.lastNarration) {
      dispatch({ type: 'seed', scene: session.scene, lastNarration: session.lastNarration });
    }
    seededRef.current = true;
  }, [
    session,
    isDriver,
    transcript.entries.length,
    sessionQuery.isFetched,
    storyRead,
  ]);

  /** Goes up with everything that is newer than a session read still on its way. */
  const turnNewsRef = useRef(0);
  const setTurnRuns = (runs: boolean) => {
    turnNewsRef.current += 1;
    setStreaming(runs);
  };
  // Another table, whose turn this page knows nothing about yet.
  useEffect(() => setTurnRuns(false), [campaignId]);
  /**
   * After missed events, ask whether a turn runs (#880). That is `status`: `state` is "running"
   * for an AI that merely is not held up, and "collaborative" while every change waits for a DM.
   */
  const readWhetherTurnRuns = () => {
    turnNewsRef.current += 1;
    const asked = turnNewsRef.current;
    const answer = (runs: boolean) => {
      if (turnNewsRef.current === asked) setStreaming(runs);
    };
    api.get<AiDmSession>(`${API}/campaigns/${campaignId}/ai-dm/session`)
      .then((fresh) => answer(fresh.status === 'running'))
      .catch(() => answer(false));
  };

  // Subscribe to the shared campaign event stream (Issue #880).
  // Opened in Driver mode. If a transport drop heals, onReconnect fetches missed events.
  useCampaignEvents(isDriver ? campaignId : undefined, {
    onEvent: (event) => {
      if ((storyRead === 'loading' || !storyLoadedRef.current) && event.type === 'transcript') {
        noteLiveLine(storyNewsRef.current, event);
      }
      dispatch({ type: 'stream', event });
      // #2381: a turn takes back the offer to let the AI go on, whoever started it.
      if (event.type === 'turn.start' || event.type === 'turn.end') invalidateAiDmTurn(queryClient, campaignId);
      if (event.type === 'turn.start') setTurnRuns(true);
      else if (event.type === 'turn.end' || event.type === 'turn.error') setTurnRuns(false);
      else if (event.type === 'tool') {
        invalidateForToolEvent(queryClient, event, {
          campaignId,
          encounterId: event.encounterId ?? activeEncounterId,
        });
      } else if (event.type === 'transcript.reset') {
        // The DM erased the log and `seq` restarted; the reducer cleared our copy, so
        // re-seed from an empty server transcript rather than a stale watermark (#572).
        // The paint cache must go too, or a reload would repaint erased scrollback that
        // the (now empty) server transcript has nothing to correct.
        clearTranscript(viewerId, campaignId);
        lastSeqRef.current = 0;
        storyNewsRef.current = noStoryNews();
        void fetchTranscript();
      } else if (event.type === 'grounding') {
        // #577: thin signal — refetch the claim list so the review card reconciles with the
        // server's verdict on the turn that just ended.
        void queryClient.invalidateQueries({ queryKey: queryKeys.aiDmGrounding(campaignId) });
      } else if (event.type === 'tool-confirmation') {
        // #1558: thin signal — refetch the authoritative queue. Without this the panel would
        // only update on its poll, and "the AI is waiting on you" would arrive up to 30s late
        // in the one situation where the delay is the whole problem.
        invalidateAiDmToolConfirmations(queryClient, campaignId);
        // #1501: a DM-APPROVED mechanical commit arms the undo lever server-side on this path
        // (collaborative handoff promotes resolve_action/apply_action to `confirm`), but an
        // approval emits a tool-confirmation frame — not a tool/state frame — so the session
        // invalidation those paths drive never fires, and useAiDmSession has no poll. Refetch the
        // session on approval so the just-armed "undo the AI's last action" control appears.
        if (event.action === 'approved') {
          invalidateAiDm(queryClient, campaignId);
          // A hidden fight sends no event of its own.
          refetchFight();
        }
      } else if (event.type === 'encounter.updated' || event.type === 'encounter.deleted') {
        // #2309: someone acted on the fight page. A change of turn always sends `updated` as well.
        refetchFight(event.encounterId);
      } else if (
        event.type === 'state' ||
        event.type === 'stuck' ||
        event.type === 'recovered' ||
        event.type === 'vote' ||
        event.type === 'takeover' ||
        event.type === 'phase'
      ) {
        // Lifecycle signals move the thin server truth — reconcile the session/seat reads
        // so the header + composer-lock reflect the new state (#340 reads the same truth).
        // #1043: `phase` belongs here for the same reason as its siblings, and more sharply.
        // Only the member who pressed Start Session / Wrap Up gets a response carrying the new
        // phase; everyone else learns it from this frame alone. Without the refetch they keep a
        // stale phase and can type into an ended session, collecting a 409 nothing warned them
        // about.
        invalidateAiDm(queryClient, campaignId);
        // `collaborative` is a running seat too: a DM may switch approval on in the middle of a turn.
        if (event.type === 'state' && event.state !== 'running' && event.state !== 'collaborative') setTurnRuns(false);
      }
    },
    onReconnect: () => {
      // Transport drop healed — refetch session + live surfaces we may have missed.
      // #572: replay exactly the transcript events that happened while we were offline,
      // from our own watermark. Gap-free by construction — `seq` is a dense per-campaign
      // sequence, so "everything after N" has one correct answer.
      void fetchTranscript(lastSeqRef.current || undefined);
      
      // Issue #880: Reconcile local turnActive/streaming state from authoritative session state
      // upon reconnection instead of simply resetting it to false.
      invalidateAiDm(queryClient, campaignId);
      invalidateAiDmToolConfirmations(queryClient, campaignId);
      readWhetherTurnRuns();

      refetchFight();
      void queryClient.invalidateQueries({ queryKey: queryKeys.campaignParty(campaignId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.campaignCharacters(campaignId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.campaignMap(campaignId) });
    },
    // Parser recovery keeps the connection; still refetch skipped stream state.
    onStreamRecovery: () => {
      // Discarded bytes may have eaten transcript frames — recover from the watermark (#572).
      void fetchTranscript(lastSeqRef.current || undefined);

      // Issue #880: Same reconciliation for stream recovery
      invalidateAiDm(queryClient, campaignId);
      invalidateAiDmToolConfirmations(queryClient, campaignId);
      readWhetherTurnRuns();

      refetchFight();
      void queryClient.invalidateQueries({ queryKey: queryKeys.campaignParty(campaignId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.campaignCharacters(campaignId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.campaignMap(campaignId) });
    },
  });

  // Auto-scroll only while the reader is pinned to the tail (#590).
  const transcriptRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const alertsRef = useRef<HTMLDivElement>(null);
  const storyRef = useRef<HTMLDivElement>(null);
  const layoutRefs = useMemo(() => ({ page: pageRef, alerts: alertsRef, story: storyRef }), []);
  // The same conditions as the early returns below: the refs exist only once the table renders.
  const tableShown = isDriver && !seatQuery.isLoading && !seatQuery.isError;
  useAiTableLayout(layoutRefs, tableShown);
  /** The reader has moved the story by hand, so a swipe may still be rolling. */
  const movedByHandRef = useRef(false);
  /** "Jump to latest" was pressed after that: until this time, or the next touch, it wins. */
  const jumpWinsUntilRef = useRef(0);
  /** One rule decides, from positions alone: see `followAfterScroll`. */
  const followRef = useRef<FeedFollow>({ follows: true, mark: 0 });
  const [followLatest, setFollowLatest] = useState(true);
  const [unreadBelow, setUnreadBelow] = useState(0);
  const prevEntryCountRef = useRef(transcript.entries.length);

  const setFollow = useCallback((next: FeedFollow) => {
    followRef.current = next;
    setFollowLatest(next.follows);
    if (next.follows) setUnreadBelow(0);
  }, []);

  useEffect(() => {
    prevEntryCountRef.current = 0;
  }, [campaignId]);

  useEffect(() => {
    const prev = prevEntryCountRef.current;
    const next = transcript.entries.length;
    prevEntryCountRef.current = next;
    setUnreadBelow((unread) => unreadAfterFeedGrowth(unread, followRef.current.follows, prev, next));
  }, [transcript.entries.length]);

  const scrollToEnd = useCallback((el: HTMLDivElement) => {
    // Prefer scrollTop over scrollIntoView — the latter can move the window when
    // nested flex overflow is still settling (issue #590 mount flake).
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    setFollow({ follows: true, mark: el.scrollTop });
  }, [setFollow]);

  // A smooth scroll starts slowly, so a wheel or key that moves up counts before the feed has moved.
  const handleReaderGesture = useCallback((up: boolean) => {
    const el = transcriptRef.current;
    if (up && el && el.scrollTop > 0 && followRef.current.follows) setFollow({ follows: false, mark: el.scrollTop });
  }, [setFollow]);

  const [jumpTappedAt, setJumpTappedAt] = useState(0);
  useEffect(() => {
    if (!jumpTappedAt) return;
    const timer = window.setTimeout(() => setJumpTappedAt(0), JUMP_STAYS_AFTER_TAP_MS);
    return () => window.clearTimeout(timer);
  }, [jumpTappedAt]);
  const jumpToLatest = useCallback(() => {
    const el = transcriptRef.current;
    if (!el) return;
    jumpWinsUntilRef.current = movedByHandRef.current ? performance.now() + SWIPE_ROLLS_MS : 0;
    scrollToEnd(el);
  }, [scrollToEnd]);

  // The story's real size, not which entry changed: during a turn the text grows in a bubble that
  // can stand above the lines of the tools it used.
  useLayoutEffect(() => {
    const el = transcriptRef.current;
    const content = contentRef.current;
    if (!tableShown || !el || !content) return;
    // A campaign switch must not inherit where the previous table stood.
    setFollow({ follows: true, mark: 0 });
    movedByHandRef.current = false;
    jumpWinsUntilRef.current = 0;

    let width = 0;
    let height = 0;
    let lastMax = 0;
    /** A finger is on the story, and whether it grew under it. */
    let held = false;
    let grew = false;
    let place: ReadingPlace | null = null;

    const settle = (scrolled: boolean) => {
      const turned = width !== el.clientWidth;
      width = el.clientWidth;
      const taller = Math.max(0, el.clientHeight - height);
      height = el.clientHeight;
      const max = el.scrollHeight - el.clientHeight;
      const end = lastMax - taller;
      lastMax = max;
      if (followRef.current.follows) place = null;
      if (max <= 1) {
        // Everything fits, so there is nothing to read back.
        setFollow({ follows: true, mark: el.scrollTop });
      } else if (performance.now() < jumpWinsUntilRef.current) {
        // Whatever moves it now is the swipe from before the press.
        scrollToEnd(el);
      } else if (turned && followRef.current.follows) {
        // Not the reader but the new width moved it.
        if (held) setFollow({ follows: true, mark: el.scrollTop });
        else scrollToEnd(el);
        grew ||= held;
      } else if (turned && place) {
        returnToPlace(el, place);
        setFollow({ follows: false, mark: el.scrollTop });
      } else {
        // Also when the story grew: a reader who follows may have moved it, with the scroll event
        // still to come, and one who reads back may be in the entry that grows.
        if (scrolled || followRef.current.follows) {
          setFollow(followAfterScroll(followRef.current, { top: el.scrollTop, max, end }));
        }
        const { follows, mark } = followRef.current;
        if (!follows) place = readingPlace(el, content);
        else if (held) grew ||= !scrolled;
        else if (!scrolled && max > mark + 1) scrollToEnd(el);
      }
    };
    const observer = new ResizeObserver(() => settle(false));
    observer.observe(el);
    observer.observe(content);

    const listening = new AbortController();
    const { signal } = listening;
    el.addEventListener('scroll', () => settle(true), { passive: true, signal });
    // A lower window can close the page up, so that the story is taller until `useAiTableLayout`
    // sizes it again. The browser moves it to its end for that moment, which is not the reader.
    // Someone who reads back is left alone: all of a short story can fit for that moment.
    window.addEventListener('resize', () => { if (followRef.current.follows) settle(false); }, { signal });
    // A screen reader scrolls without any of these: its jump follows no swipe, and holds nothing.
    const byHand = ({ target }: Event) => {
      jumpWinsUntilRef.current = 0;
      if (el.contains(target as Node)) movedByHandRef.current = true;
    };
    for (const kind of ['touchstart', 'touchmove', 'pointerdown', 'wheel', 'keydown']) {
      window.addEventListener(kind, byHand, { capture: true, passive: true, signal });
    }
    // Under a finger the page never scrolls by itself, so even the slowest drag adds up.
    const release = () => {
      // By the next frame the page knows how far a quick swipe went.
      if (grew) window.requestAnimationFrame(() => settle(false));
      held = grew = false;
      jumpWinsUntilRef.current = 0;
    };
    el.addEventListener('touchstart', ({ target }) => {
      held = true;
      // A touch ends on what it began on, even when new text has replaced that in the page.
      for (const end of ['touchend', 'touchcancel']) target?.addEventListener(end, release, { once: true, signal });
    }, { passive: true, signal });
    window.addEventListener('blur', release, { signal });
    return () => {
      observer.disconnect();
      listening.abort();
    };
  }, [tableShown, campaignId, scrollToEnd, setFollow]);

  const story = { transcript, news: storyNewsRef.current, dispatch };
  const ai = useAiControls({
    campaignId,
    isDm,
    canAct: canCompose,
    streaming,
    story,
    fight: activeEncounter && { turn: currentCombatantName },
    saveCopy: () => saveTranscript(viewerId, campaignId, transcript),
  });

  // ---- Gated / off / loading states --------------------------------------
  // The onboarding issue (#343) owns the rich explainer/checklist; here we render only
  // the minimal fallback the issue calls for (message + a settings link).
  //
  // Issue #1711 (sibling audit off the Dashboard <h1> gap): this route had NO heading
  // element at all — the "Scene" label below is a small uppercase tag, not a heading,
  // and `Gate`'s `title` renders as a plain `<p>`. Every early-return branch below gets
  // its own sr-only `<PageTitle>` (rather than restructuring the control flow into one
  // shared wrapper) so the one-h1-per-route landmark exists regardless of which state
  // the table is in, without changing any of this page's visible design.

  if (seatQuery.isLoading) {
    return (
      <div className="max-w-3xl mx-auto px-4 mt-8">
        <PageTitle className="sr-only">{t('table.title')}</PageTitle>
        <Skeleton lines={6} />
      </div>
    );
  }

  if (seatQuery.isError) {
    // Onboarding (#343): a blocked seat read maps to a friendly explainer + deep link
    // (aiGate.ts) instead of a bare 403, and a DM gets the full setup checklist.
    return (
      <>
        <PageTitle className="sr-only">{t('table.title')}</PageTitle>
        <Gate campaignId={campaignId} isDm={isDm} isAdmin={isAdmin} error={seatQuery.error} />
      </>
    );
  }

  if (!isDriver) {
    const off = seat?.mode === 'off';
    return (
      <>
        <PageTitle className="sr-only">{t('table.title')}</PageTitle>
        <Gate
          campaignId={campaignId}
          isDm={isDm}
          isAdmin={isAdmin}
          icon={off ? 'moon' : 'shaking-hands'}
          title={off ? t('table.offTitle') : t('table.coDmTitle')}
          hint={off ? t('table.offHint') : t('table.coDmHint')}
          // Off + DM → the setup checklist. Co-DM → the transparency explainer (the AI
          // co-DMs via proposals, so the Table isn't where it's played).
          showChecklist={off && isDm}
          showTransparency={!off}
        />
      </>
    );
  }

  /** The way back to a fight: the live one, and the one this person came from. */
  const fightLinkFor = (fight: (typeof fightLinks)[number]) => (
    <Link
      key={fight.id}
      to={`/c/${campaignId}/encounters/${fight.id}`}
      className="cf-inset cf-ai-table__fight"
      data-testid="ai-table-fight-link"
    >
      <span className="flex text-[var(--color-accent)]"><GameIcon slug="crossed-swords" size={UI_ICON_SIZE.sm} /></span>
      <span className="font-semibold truncate">
        {fight.status === 'running' ? t('table.liveEncounterTitle') : fight.name}
      </span>
      {fight.id === activeEncounterId && currentCombatantName && (
        <span className="cf-ai-table__fight-more text-secondary truncate">· {t('table.liveEncounterTurn', { name: currentCombatantName })}</span>
      )}
      <span className="cf-ai-table__fight-more ms-auto shrink-0 text-[var(--color-accent)]">
        {t('table.openTracker')} <span aria-hidden="true" className="inline-block rtl:-scale-x-100">→</span>
      </span>
    </Link>
  );

  return (
    <div ref={pageRef} className="cf-ai-table">
      {/* Issue #1711: sr-only landmark — see the comment above the gated-state returns. */}
      <PageTitle className="sr-only">{t('table.title')}</PageTitle>
      <AiBar ai={ai}>{fightLinks.map(fightLinkFor)}</AiBar>

      {/* What needs an answer now. It takes only the height the story can spare, but always enough
          for each open item's first line and buttons (see `.cf-ai-table__need`). */}
      <div ref={alertsRef} className="cf-ai-table__alerts" data-testid="ai-table-alerts">
        {!ai.toolsOpen && <AiProblems ai={ai} also={approval.problem} />}
        <AiWaiting ai={ai} fightOnScreen={fightLinks.length === 1 ? fightLinks[0].id : undefined} />
        <AiPhaseNote ai={ai} />

        {/* #577: rulings the server could NOT trace to an authorized retrieval this turn. The
            transcript keeps every word the AI said; this labels the claims inside it, and lets a
            DM correct one into every later turn. One line until someone opens it. */}
        <GroundingPanel campaignId={campaignId} isDm={isDm} collapsible />
      </div>

      {/* Transcript — named log landmark with aria-live=off so token deltas
          never spam SRs. `AiNarration` below owns polite additions. */}
      <Card ref={storyRef} density="comfortable" flush className="cf-ai-table__story">
        <div
          ref={transcriptRef}
          {...NARRATION_VISUAL_TRANSCRIPT}
          onWheel={(e) => handleReaderGesture(e.deltaY < 0)}
          onKeyDown={(e) => handleReaderGesture(
            e.target === e.currentTarget
              && (['ArrowUp', 'PageUp', 'Home'].includes(e.key) || (e.key === ' ' && e.shiftKey)),
          )}
          className="cf-ai-table__log"
          aria-label={t('table.transcriptLabel')}
          aria-busy={streaming || undefined}
          tabIndex={0}
          style={{ overflowAnchor: 'none' }}
        >
          <div ref={contentRef} className="space-y-3">
            {/* First, where the older text will stand: a new line can come in before it. */}
            {storyRead === 'loading' && <Skeleton lines={4} />}
            {transcript.entries.length === 0 ? (
              storyRead === 'ready' && (
                <EmptyState icon="campfire" title={t('table.emptyTitle')} hint={t('table.emptyHint')} />
              )
            ) : (
              transcript.entries.map((entry) => (
                <TranscriptRow
                  key={entry.id}
                  entry={entry}
                  campaignId={campaignId}
                  encounterId={activeEncounterId}
                />
              ))
            )}
            {/* Last, where someone who follows the story sees it. */}
            {(storyRead === 'failed' || storyRead === 'retrying') && (
              <ErrorNote message={t('table.storyFailed')} onRetry={retryStory} pending={storyRead === 'retrying'} />
            )}
          </div>
        </div>
        {(!followLatest || jumpTappedAt > 0) && (
          <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10">
            <Btn
              type="button"
              onClick={jumpToLatest}
              // While a swipe still rolls, some browsers use up the tap to stop it and send no click.
              onPointerDown={({ pointerType }) => {
                // A second tap keeps the button until the finger is up again.
                if (pointerType === 'touch') setJumpTappedAt(performance.now());
              }}
              onPointerUp={({ pointerType, currentTarget, clientX, clientY }) => {
                if (pointerType !== 'touch' || !currentTarget.contains(document.elementFromPoint(clientX, clientY))) return;
                setJumpTappedAt(performance.now());
                jumpToLatest();
              }}
              data-testid="transcript-jump-latest"
            >
              {unreadBelow > 0
                ? t('table.jumpToLatestUnread', { count: unreadBelow })
                : t('table.jumpToLatest')}
            </Btn>
          </div>
        )}
      </Card>

      <AiNarration ai={ai} story={story} loading={storyRead === 'loading'} encounterId={activeEncounterId} />
      <AiComposer ai={ai} />
      <AiMore ai={ai}>
        <AiProblems ai={ai} also={approval.problem} />
        <div className="flex items-start gap-3 flex-wrap">
          <AiScene ai={ai} />
          <BudgetMeter used={seat?.tokensUsed ?? 0} budget={seat?.tokenBudget ?? 0} />
        </div>
        {isDm && aiRunsGame(seat) && <ApprovalSwitch approval={approval} />}
        <AiSceneField ai={ai} />
        {fightLinks.map(fightLinkFor)}
        <AiTools ai={ai} />
        {isDm && <CheckRequestPanel campaignId={campaignId} />}
        {isDm && readiness && (
          <div className="cf-inset p-2 text-[11px] text-secondary" data-testid="ai-run-cost-estimate">
            <span className="font-semibold text-[var(--color-neutral-300)]">{t('aiOnboarding.runCost.label')}</span>{' '}
            {/* Prompt/completion only when the server has a real split to report. On a
                campaign with metered turns it has a total and nothing more. */}
            {readiness.estimatedCost.estimatedPromptTokens === null ||
            readiness.estimatedCost.estimatedCompletionTokens === null
              ? t('aiOnboarding.runCost.summaryTotal', {
                  tokens: formatNumber(readiness.estimatedCost.estimatedTotalTokens),
                })
              : t('aiOnboarding.runCost.summary', {
                  tokens: formatNumber(readiness.estimatedCost.estimatedTotalTokens),
                  prompt: formatNumber(readiness.estimatedCost.estimatedPromptTokens),
                  completion: formatNumber(readiness.estimatedCost.estimatedCompletionTokens),
                })}{' '}
            {/* #1065 — the same money line as the settings card, from the same basis. It
                used to render `toFixed(4)` against a hardcoded-null figure: five decimal
                places of implied accuracy on an estimate that did not exist. */}
            {runCostUsd !== null && t('aiOnboarding.runCost.usdKnown', { usd: runCostUsd })}
            {/* The full reason-specific disclosure, not the generic "USD varies by
                provider/model" this used to show. The DM standing at the composer about to
                spend money is the person best placed to act on "this campaign uses a custom
                endpoint and nobody has priced it" — telling them less than the settings card
                does, at the moment it matters most, was the wrong way round. */}
            {runCostUsd === null && (
              <CostDisclosure
                className="mt-1"
                basis={readiness.estimatedCost.basis ?? AI_COST_BASIS_UNKNOWN}
                amount={null}
                scopeKey="aiOnboarding.cost.scopePerTurn"
              />
            )}
          </div>
        )}
        <AiRememberSwitch ai={ai} />
      </AiMore>
      <AiUndoMessage ai={ai} />
    </div>
  );
}

/** The token-budget meter in the header. */
function BudgetMeter({ used, budget }: { used: number; budget: number }) {
  const { t } = useTranslation();
  if (budget <= 0) {
    return <span className="text-[11px] text-secondary">{t('table.noBudget')}</span>;
  }
  const pct = Math.max(0, Math.min(100, (used / budget) * 100));
  const tone = pct > 90 ? '#f43f5e' : pct > 70 ? '#f59e0b' : 'var(--color-accent)';
  return (
    <div className="text-right">
      <div className="text-[10px] uppercase tracking-widest text-secondary">{t('table.tokenBudget')}</div>
      <div
        className="mt-1 rounded-full overflow-hidden"
        style={{ width: 120, height: 6, background: 'var(--color-neutral-800)' }}
        role="progressbar"
        aria-label={t('table.tokenBudget')}
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div style={{ width: `${pct}%`, height: '100%', background: tone }} />
      </div>
      <div className="text-[10px] text-secondary mt-0.5">
        {t('table.tokensUsedOf', { used: formatNumber(used), budget: formatNumber(budget) })}
      </div>
    </div>
  );
}


/**
 * Gated/off/error fallback for the Table page (onboarding #343). This lives ABOVE and
 * OUTSIDE the driver-mode render (and thus clear of the #340 SEAM): it's only reached by
 * the early returns for the loading/error/off/co-DM states.
 *
 * Three shapes:
 *   - `error` given → the mapped gate explainer (aiGate.ts) + link; DMs also get the
 *     full setup checklist so a real gate is actionable, not a dead end.
 *   - `showChecklist` → the DM setup stepper (seat is off).
 *   - `showTransparency` → the player-facing "what the AI sees" note (co-DM state).
 */
function Gate({
  icon = 'cancel',
  title,
  hint,
  campaignId,
  isDm,
  isAdmin,
  error,
  showChecklist,
  showTransparency,
}: {
  icon?: string;
  title?: string;
  hint?: string;
  campaignId: number;
  isDm: boolean;
  isAdmin: boolean;
  error?: unknown;
  showChecklist?: boolean;
  showTransparency?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="max-w-lg mx-auto px-4 mt-10 space-y-4">
      <Card className="space-y-3">
        {error !== undefined ? (
          <>
            <p className="flex justify-center text-[var(--color-neutral-400)]"><GameIcon slug={icon} size={30} reserveSpace /></p>
            {/* Only surface the fix link when the current viewer can act on it. */}
            <AiGateExplainer err={error} campaignId={campaignId} canFix={isDm || isAdmin} />
          </>
        ) : (
          <div className="text-center space-y-2">
            <p className="flex justify-center text-[var(--color-neutral-400)]"><GameIcon slug={icon} size={30} reserveSpace /></p>
            {title && <p className="font-bold text-[var(--color-text)]">{title}</p>}
            {hint && <p className="text-sm text-[var(--color-neutral-400)]">{hint}</p>}
            {isDm && !showChecklist && (
              <Link to={`/c/${campaignId}/settings#ai-dm`} className="cf-btn inline-flex no-underline">
                {t('table.openSettings')}
              </Link>
            )}
          </div>
        )}
        {showTransparency && <AiTransparencyNote />}
      </Card>

      {(showChecklist || (error !== undefined && isDm)) && (
        <Card>
          <AiSetupChecklist campaignId={campaignId} isAdmin={isAdmin} />
        </Card>
      )}
    </div>
  );
}
