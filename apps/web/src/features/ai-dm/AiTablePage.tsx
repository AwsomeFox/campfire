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
 * The stuck-ladder banner + recovery levers (#340), co-DM draft buttons (#341), the
 * scribe (#342) and onboarding checklist (#343) are OWNED BY THEIR OWN ISSUES — this
 * page leaves clearly-marked seams for them (see the `session.stuck` / `session.state`
 * region below) and renders only a minimal fallback for the gated/off states.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AI_COST_BASIS_UNKNOWN,
  AI_DM_TRANSCRIPT_LIST_MAX_LIMIT,
  type AiDmReadiness,
  type AiDmTranscriptPage,
  type Character,
  type Encounter,
  type EncounterWithCombatants,
} from '@campfire/schema';
import { api, API, ApiError, translateApiError } from '../../lib/api';
import { formatNumber } from '../../lib/format';
import { useAuth } from '../../app/auth';
import { GameIcon } from '../../components/GameIcon';
import { PageTitle } from '../../components/PageTitle';
import { UndoSnackbar } from '../../components/UndoSnackbar';
import {
  queryKeys,
  useAiDmSeat,
  useAiDmGoOn,
  useAiDmToolConfirmations,
  useAiTurnProposals,
  useTableSafety,
  useAiDmSession,
  invalidateAiDm,
  invalidateEncounter,
  invalidateTableSafety,
  invalidateAiDmToolConfirmations,
  type AiDmSession,
} from '../../lib/query';
import type { DriverLastUndoableCommit } from '@campfire/schema';
import { useCampaignEvents } from '../../lib/useCampaignEvents';
import { aiDmPauseRequest } from './aiDmPause';
import { nextUndoLeverState, resolveUndoPostError } from './aiDmUndoLever';
import { GoOnOffer } from './GoOnOffer';
import { ToolConfirmationsPanel, type ConfirmationFailure } from './ToolConfirmationsPanel';
import { ApprovalSwitch, useApprovalSwitch } from './ApprovalSwitch';
import { aiRunsGame } from './aiRunsGame';
import {
  transcriptReducer,
  catchUpSeq,
  clearTranscript,
  loadTranscript,
  messageArrived,
  newClientRef,
  saveTranscript,
  speakerPrefix,
  emptyTranscript,
} from './transcript';
import { invalidateForToolEvent } from './toolActivity';
import { isTranscriptRememberEnabled, setTranscriptRemember } from './transcriptPrivacy';
import { usePendingHydrate } from './usePendingHydrate';
import {
  advanceNarrationLog,
  announceableEntryIds,
  beginNarrationLogLive,
  collectPreLiveAnnounceableIds,
  formatNarrationLogAddition,
  nextComposerStatusAnnouncement,
  NARRATION_LOG_LIVE_REGION,
  NARRATION_STATUS_LIVE_REGION,
  NARRATION_VISUAL_TRANSCRIPT,
  resolveComposerA11ySnapshot,
  type ComposerA11ySnapshot,
  type NarrationLogAddition,
  type NarrationLogCursor,
} from './narrationAccessibility';
import {
  followAfterScroll,
  readingPlace,
  returnToPlace,
  unreadAfterFeedGrowth,
  type FeedFollow,
  type ReadingPlace,
} from './feedScrollFollow';
import { AiSetupChecklist, AiGateExplainer, AiTransparencyNote } from './AiSetupChecklist';
import { StuckLadder } from './StuckLadder';
import { AiTableWaiting, type WaitingItem } from './AiTableWaiting';
import { GroundingPanel } from './GroundingPanel';
import { CheckRequestPanel } from '../encounters/CheckRequests';
import { TranscriptRow, systemText } from './AiDmTranscriptUi';
import { Field } from '../../components/Field';
import { Toggle } from '../../components/Toggle';
import { AI_TABLE_FIELD, AI_TABLE_PREFIX } from '../../components/formFieldLabels';
import { Btn, Card, Chip, Dialog, EmptyState, ErrorNote, Skeleton, type ChipVariant } from '../../components/ui';
import { formatUsdRangeValue } from './costEstimate';
import { appendQuickRequest } from './quickRequest';
import { CostDisclosure } from './CostDisclosure';
import { useAiTableLayout } from './useAiTableLayout';
import { UI_ICON_SIZE } from '../../lib/uiIcons';

/** Seat status → chip variant for the header status pill. */
const STATUS_VARIANT: Record<'idle' | 'narrating' | 'paused' | 'human' | 'collaborative', ChipVariant> = {
  idle: 'available',
  narrating: 'active',
  paused: 'private',
  human: 'dm',
  // #1051 — a healthy, running seat with its mechanics deferred, so it reads as active rather
  // than as a stopped state.
  collaborative: 'dm',
};

/** So long the button stays after a tap: a late click, or a second tap, must not press what is under it. */
const JUMP_STAYS_AFTER_TAP_MS = 700;
/** A swipe that still rolls when the button is pressed has stopped by then. */
const SWIPE_ROLLS_MS = 5000;

export default function AiTablePage() {
  const { t } = useTranslation();
  const params = useParams<{ campaignId: string }>();
  const campaignId = params.campaignId ? Number(params.campaignId) : undefined;
  const { me, ready: authReady, roleIn, isAdmin } = useAuth();
  const queryClient = useQueryClient();

  const role = campaignId !== undefined ? roleIn(campaignId) : null;
  const isDm = role === 'dm';
  const canCompose = role === 'dm' || role === 'player';

  const seatQuery = useAiDmSeat(campaignId);
  const seat = seatQuery.data;
  const isDriver = seat?.mode === 'driver';

  const sessionQuery = useAiDmSession(campaignId);
  const session = sessionQuery.data;
  const approval = useApprovalSwitch(campaignId);
  const readinessQuery = useQuery({
    queryKey: campaignId !== undefined ? queryKeys.aiDmReadiness(campaignId) : ['ai-dm', 'readiness', 'disabled'],
    queryFn: () => api.get<AiDmReadiness>(`${API}/campaigns/${campaignId}/ai-dm/readiness`),
    enabled: campaignId !== undefined && isDriver && isDm,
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
  const latestTranscript = useRef(transcript);
  latestTranscript.current = transcript;

  /**
   * The shared hydrate/identity latch (#572, #573). `viewerId` is null until `/me` has
   * resolved, and every transcript storage entry point is a no-op for a null viewer — so
   * "never hydrate before identity is established" needs no separate flag here.
   */
  const pendingHydrate = usePendingHydrate({ ready: authReady, userId: me?.user.id ?? null });
  const viewerId = pendingHydrate.viewerId;
  const [rememberTranscript, setRememberTranscript] = useState(false);
  // Read the device grant once identity settles, and re-read on an identity change: it is
  // per-user, so the previous account's answer must never carry over. Default false.
  useEffect(() => {
    setRememberTranscript(isTranscriptRememberEnabled(viewerId));
  }, [viewerId]);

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

  const [input, setInput] = useState('');
  const [sceneField, setSceneField] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pauseError, setPauseError] = useState<string | null>(null);
  // While the whole table is paused the server refuses to resume the AI alone.
  const tableHeld = useTableSafety(isDm ? campaignId : undefined).data?.active === true;
  const [pauseBusy, setPauseBusy] = useState(false);
  useEffect(() => setPauseError(null), [tableHeld]);
  // #1501 — DM undo of the AI's last reversible action. `undoSnackbar` holds the commit a fresh
  // snackbar is offering; `seenUndoChainRef` stops a reload that rehydrates a commit from
  // re-popping it. A failed undo is surfaced via `undoError` rather than swallowed, EXCEPT a 404
  // (the lever is already gone — superseded or reversed), which just dismisses the snackbar.
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoSnackbar, setUndoSnackbar] = useState<DriverLastUndoableCommit | null>(null);
  const [undoError, setUndoError] = useState<string | null>(null);
  const seenUndoChainRef = useRef<string | null>(null);
  // `nextUndoLeverState` seeds `seenUndoChainRef` from the FIRST loaded session so a lever that
  // pre-existed when the DM (re)opened the table (prior visit, or react-query cache rehydration)
  // doesn't pop a stale undo; only actions armed after mount pop. Sticky once set.
  const undoLeverSeededRef = useRef(false);
  // The campaign on screen, so that an undo that answers after a switch changes and says nothing.
  const undoCampaignRef = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    undoCampaignRef.current = campaignId;
  }, [campaignId]);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [takeoverError, setTakeoverError] = useState<string | null>(null);
  const [takeoverBusy, setTakeoverBusy] = useState(false);
  // The controls a table reaches for now and then, folded away so the story keeps the page.
  const [toolsOpen, setToolsOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const toolsTitleId = useId();
  const toolsCloseRef = useRef<HTMLButtonElement>(null);

  const [approvalFailures, setApprovalFailures] = useState<ConfirmationFailure[]>([]);
  // Shared with ToolConfirmationsPanel; here for how many are waiting.
  const confirmationsQuery = useAiDmToolConfirmations(campaignId, isDm && isDriver);
  const proposalsQuery = useAiTurnProposals(campaignId, isDm && isDriver);
  const changesWaiting = (confirmationsQuery.data?.length ?? 0) + (proposalsQuery.data?.length ?? 0);
  const canGoOn = useAiDmGoOn(campaignId, isDm && isDriver);

  // Party roster — resolves this member's character name for speaker attribution, and
  // is also a live surface refreshed by party-touching tool events.
  const charactersQuery = useQuery({
    queryKey: campaignId !== undefined ? queryKeys.campaignCharacters(campaignId) : ['characters', 'disabled'],
    queryFn: () => api.get<Character[]>(`${API}/campaigns/${campaignId}/characters`),
    enabled: campaignId !== undefined && isDriver,
  });

  // Live-encounter strip: the running encounter this table sits beside (design point 4).
  const encountersQuery = useQuery({
    queryKey: campaignId !== undefined ? queryKeys.campaignEncounters(campaignId) : ['encounters', 'disabled'],
    queryFn: () => api.get<Encounter[]>(`${API}/campaigns/${campaignId}/encounters`),
    enabled: campaignId !== undefined && isDriver,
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
    if (campaignId !== undefined) void queryClient.invalidateQueries({ queryKey: queryKeys.campaignEncounters(campaignId) });
    if (encounterId !== undefined) invalidateEncounter(queryClient, encounterId);
  };
  const currentCombatantName = useMemo(() => {
    const d = activeEncounterQuery.data;
    if (!d?.currentCombatantId) return undefined;
    return d.combatants.find((c) => c.id === d.currentCombatantId)?.name;
  }, [activeEncounterQuery.data]);

  // Speaker identity for the composer (design point 3): the character this member owns
  // when they have one, else their display name. #317 fences the raw input server-side,
  // so the prefix is flavour for the model, not authority.
  const myMembership = me?.memberships.find((m) => m.campaignId === campaignId);
  const myCharacter = charactersQuery.data?.find((c) => c.id === myMembership?.characterId);
  const memberName = me?.user.displayName || me?.user.username || t('table.you');
  const characterName = myCharacter?.name;

  /**
   * Which (viewer, campaign) the reducer state currently holds. Starts as "nobody" —
   * unlike before #573 the reducer no longer hydrates in its initializer — and is
   * re-pointed by the load effect below. Needed because a table -> table param change (or
   * an account switch) reuses this component instance, so for one render `campaignId` /
   * `viewerId` are already the NEW owner while `transcript` still holds the OLD one's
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
    if (campaignId === undefined || viewerId === null) return;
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
  const fetchTranscript = useCallback(
    async (after?: number) => {
      if (campaignId === undefined) return;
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
          if (res.items.length > 0) dispatch({ type: 'serverEvents', events: res.items });
          if (watermark === undefined) setStoryRead('ready');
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
    if (campaignId === undefined || !isDriver) return;
    // #573: no hydrate, no fetch, no seed until `/me` has established who is looking.
    if (pendingHydrate.identityPending || viewerId === null) return;
    if (transcriptLoadedFor.current === transcriptOwnerKey) return;
    transcriptLoadedFor.current = transcriptOwnerKey;
    setStoryRead('loading');
    // TABLE -> TABLE campaign switch. `/c/:campaignId/table` is one unkeyed route element,
    // so React reuses this component instance when only the param changes — the reducer's
    // lazy initializer does NOT re-run. That transition is reachable: the always-mounted
    // notifications bell lists cross-campaign items and navigates straight to
    // `/c/<other>/table` for an ai_dm_alert. Without this reset, the previous campaign's
    // entries survive, the new campaign's authoritative events MERGE into them, and the
    // save effect then persists the old table's transcript under the new campaign's cache
    // key. A transcript is exactly the wrong thing to leak between tables.
    //
    // A reset dispatch rather than `key={campaignId}` on the route: remounting would also
    // discard scroll/follow position and re-run the whole seed + screen-reader settle
    // sequence, and this is the narrower, local fix.
    // Runs on the FIRST established owner as well as on every switch, because since #573
    // the reducer no longer hydrates in its lazy initializer — this effect is the only
    // thing that ever loads the cache, and it cannot run before `/me` has answered.
    lastSeqRef.current = 0;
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
  // `narrationLogLive` stays false until this phase settles so the SR log mirror does not
  // treat the delayed seed as live additions (#1077 / Bugbot).
  const seededRef = useRef(false);
  const [narrationLogLive, setNarrationLogLive] = useState(false);
  // When viewer→driver reseeds after the log already went live, re-baseline so join
  // context is silenced instead of announced as live additions.
  const silenceSeedBaselineRef = useRef(false);
  const narrationLogCursorRef = useRef<NarrationLogCursor | null>(null);
  const pendingPreLiveIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    // A campaign switch queued a hydrate this commit cannot see yet; every branch below
    // reads `transcript.entries`, so this pass's view belongs to the PREVIOUS table.
    if (pendingHydrate.consume()) return;
    if (transcript.entries.length > 0) {
      // Hydrated history (or seed applied on the previous commit): no further seed.
      if (!seededRef.current) seededRef.current = true;
      if (!narrationLogLive) setNarrationLogLive(true);
      return;
    }
    if (seededRef.current) {
      if (!narrationLogLive) setNarrationLogLive(true);
      return;
    }
    // Seat still loading: `isDriver` is false while data is missing, but a driver
    // session seed may still arrive — wait before enabling the live log.
    if (!seatQuery.isFetched) return;
    // #572: never seed a "joined mid-session" placeholder before the AUTHORITATIVE
    // transcript has answered, also when it could not at first. The placeholder existed only
    // because there was no server transcript to page through; seeding over one would duplicate
    // the last narration and give this browser a transcript nobody else has.
    if (isDriver && storyRead !== 'ready') return;
    if (!isDriver) {
      // Do NOT set seededRef — a later seat switch into driver with an empty
      // transcript must still run session join-context seeding (#1077 recovery).
      if (!narrationLogLive) setNarrationLogLive(true);
      return;
    }
    // Driver: wait for the session read so join-context seed can land in the same
    // settle pass as enabling the live log (empty/error session → empty baseline).
    if (!sessionQuery.isFetched) return;
    if (session?.scene || session?.lastNarration) {
      // If SR log already went live (viewer → driver), hold the live region and
      // re-baseline so join-context seed is silenced rather than announced.
      if (narrationLogLive) {
        narrationLogCursorRef.current = null;
        pendingPreLiveIdsRef.current.clear();
        silenceSeedBaselineRef.current = true;
        setNarrationLogLive(false);
        dispatch({ type: 'seed', scene: session.scene, lastNarration: session.lastNarration });
        seededRef.current = true;
        // Next pass (entries.length > 0) re-enables live and silences the seed.
        return;
      }
      dispatch({ type: 'seed', scene: session.scene, lastNarration: session.lastNarration });
    }
    seededRef.current = true;
    // Batched with the seed dispatch so the next commit sees seeded entries + live
    // together; the log effect then silences the baseline instead of announcing it.
    setNarrationLogLive(true);
  }, [
    session,
    isDriver,
    transcript.entries.length,
    seatQuery.isFetched,
    sessionQuery.isFetched,
    narrationLogLive,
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
      if (campaignId === undefined) return;
      dispatch({ type: 'stream', event });
      // #2381: a turn takes back the offer to let the AI go on, whoever started it.
      if (event.type === 'turn.start' || event.type === 'turn.end') invalidateAiDmToolConfirmations(queryClient, campaignId);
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
      if (campaignId === undefined) return;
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
      if (campaignId === undefined) return;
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

  // Composer lock: streaming OR a state the stuck-ladder issue (#340) owns.
  const paused = session?.state === 'paused';
  // #1043 — default to `active` while the session read is in flight, so the lifecycle controls
  // render in their normal state rather than flickering through a phase nobody is in.
  const phase = session?.phase ?? 'active';
  const humanControl = session?.state === 'human_control';
  // #1051. This flag only reports the MODE. The approval surface for the calls it defers is
  // #1558's `ToolConfirmationsPanel`, mounted above the transcript on this same page — so a DM
  // who sees this status also sees, and resolves, the queue the mode fills.
  const collaborative = session?.state === 'collaborative';
  // #2232 — an AI problem never locks the box: the server accepts a new message, which also clears
  // the stuck state. Only the help text changes. (With no budget left, a message cannot help.)
  const awaiting = session?.state === 'awaiting_players' && session.stuck?.reason !== 'budget_exhausted';
  // #1043 — an ENDED session locks the composer too.
  //
  // This was deliberately left unlocked at first, on the reasoning that `locked` is the
  // seat-UNAVAILABLE lock and `ended` is one click from cleared, so grey-ing it out would frame an
  // affordance as a permission problem. That reasoning does not survive the actual consequence:
  // after a normal wrap-up EVERY up-to-date client shows a composer whose submit the server
  // ALWAYS rejects with AI_DM_SESSION_ENDED. An input that cannot succeed is not an affordance,
  // it is a trap, and it springs on everyone rather than only on a client that missed a frame.
  //
  // The distinction that was really being drawn is preserved by `lockReason`, not by leaving the
  // box enabled: the lock states its cause in the composer's own help text and placeholder, the
  // phase note repeats it, and Start Session stays visible in the header — player+, so any member
  // still clears it in one click. The seat is not what is unavailable; the session is over, and
  // now the composer says so instead of letting you find out by being refused.
  const ended = phase === 'ended';
  // #2452 — the AI takes no new turn while its changes wait for a DM.
  const waitingForDm = session?.waitingForDm === true;
  const locked = streaming || paused || humanControl || ended || waitingForDm;
  const lockReason = streaming
    ? t('table.composerLockedStreaming')
    : paused
      ? t('table.composerLockedPaused')
      : humanControl
        ? t('table.composerLockedHuman')
        : ended
          ? t('table.composerLockedEnded')
          : waitingForDm
            ? t(isDm ? 'table.composerLockedApproval' : 'table.waitingForDm')
            : null;

  // #1077: SR live regions. The visible transcript mutates token-by-token, so a
  // mirror only gains finished additions (turn.end / player / system). Status
  // covers turn.start/end + composer lock/unlock without flooding SRs.
  const [narrationLogMirror, setNarrationLogMirror] = useState<NarrationLogAddition[]>([]);
  const [a11yStatus, setA11yStatus] = useState('');
  const composerA11yRef = useRef<ComposerA11ySnapshot | null>(null);
  // Hydrated localStorage ids on first commit — never treat as pre-live pending.
  const mountBaselineIdsRef = useRef<Set<string> | null>(null);
  if (mountBaselineIdsRef.current === null) {
    mountBaselineIdsRef.current = announceableEntryIds(transcript.entries);
  }

  useEffect(() => {
    // Delay until seed/hydration settles — an early pass on [] would pin an empty
    // cursor and then announce the later session seed as live additions.
    if (!narrationLogLive) {
      // Viewer→driver reseed hold: do not mark seed lines as pre-live pending.
      if (silenceSeedBaselineRef.current) return;
      // Keep early finished turns pending so the go-live silence pass cannot
      // permanently suppress a streamed DM that completed before seeding (#1077).
      for (const id of collectPreLiveAnnounceableIds(
        transcript.entries,
        mountBaselineIdsRef.current!,
      )) {
        pendingPreLiveIdsRef.current.add(id);
      }
      return;
    }
    if (narrationLogCursorRef.current === null) {
      const pending = silenceSeedBaselineRef.current
        ? new Set<string>()
        : pendingPreLiveIdsRef.current;
      silenceSeedBaselineRef.current = false;
      const started = beginNarrationLogLive(transcript.entries, pending);
      narrationLogCursorRef.current = started.cursor;
      pendingPreLiveIdsRef.current.clear();
      if (started.additions.length === 0) return;
      setNarrationLogMirror((prev) => [...prev, ...started.additions]);
      return;
    }
    const advanced = advanceNarrationLog(transcript.entries, narrationLogCursorRef.current);
    narrationLogCursorRef.current = advanced.cursor;
    if (advanced.additions.length === 0) return;
    setNarrationLogMirror((prev) => [...prev, ...advanced.additions]);
  }, [transcript.entries, narrationLogLive]);

  useEffect(() => {
    // Non-streaming lock reasons already carry the localized copy; streaming uses
    // the same "DM is narrating…" string as the composer placeholder.
    // Viewers must not hear "Composer unlocked…" — the composer isn't shown.
    const next = resolveComposerA11ySnapshot(streaming, streaming ? null : lockReason);
    const message = nextComposerStatusAnnouncement(composerA11yRef.current, next, {
      streaming: t('table.composerLockedStreaming'),
      ready: canCompose ? t('table.composerUnlocked') : t('table.narrationReady'),
    });
    composerA11yRef.current = next;
    if (message) setA11yStatus(message);
  }, [streaming, lockReason, canCompose, t]);

  const placeholder = activeEncounter
    ? currentCombatantName
      ? t('table.composerPlaceholderTurn', { name: currentCombatantName })
      : t('table.composerPlaceholderCombat')
    : t('table.composerPlaceholder');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || locked || submitting || campaignId === undefined) return;
    setSubmitting(true);
    setSubmitError(null);
    // #572: a correlation token so the authoritative echo REPLACES this client's optimistic
    // entry instead of rendering the action twice. Deliberately a token, not a content
    // match — two players typing the same words in the same round are two real lines.
    const clientRef = newClientRef();
    const body: {
      input: string;
      scene?: string;
      characterId?: number;
      clientRef: string;
      characterName?: string;
      displayText: string;
    } = {
      // `input` is what the MODEL sees (speaker-prefixed, #317); `displayText` is what the
      // TABLE reads. Keeping them separate stops the prefix leaking into the shared log.
      input: `${speakerPrefix(memberName, characterName)} ${text}`,
      characterId: myMembership?.characterId ?? undefined,
      clientRef,
      characterName,
      displayText: text,
    };
    if (isDm && sceneField.trim()) body.scene = sceneField.trim();
    try {
      await api.post(`${API}/campaigns/${campaignId}/ai-dm/message`, body);
      // Echo our own action. The action is now ALSO broadcast to everyone else (the #572
      // fix), so this echo exists only to close the round-trip gap for the sender — and it
      // is a no-op if the server frame already beat the HTTP response back, because the
      // reducer dedups on `clientRef` in BOTH directions.
      dispatch({ type: 'localPlayer', memberName, characterName, text, clientRef });
      setInput('');
      setSceneField('');
    } catch (err) {
      if (messageArrived(latestTranscript.current, clientRef, err)) {
        setInput('');
        setSceneField('');
        return;
      }
      // 403 (gate/turn cap) / 503 (provider) messages are shown verbatim.
      setSubmitError(translateApiError(err, t));
    } finally {
      setSubmitting(false);
    }
  }

  /**
   * Session lifecycle (#1043). Both run a real AI turn server-side, so they go through every
   * gate a player action does — a paused or frozen seat refuses them and the phase is left
   * alone. The button is disabled while a lifecycle turn is in flight, but the server is the
   * authority: it 409s a second start rather than trusting this.
   */
  async function onLifecycle(action: 'start-session' | 'wrap-up') {
    if (campaignId === undefined) return;
    setLifecycleBusy(true);
    setLifecycleError(null);
    try {
      await api.post(`${API}/campaigns/${campaignId}/ai-dm/${action}`);
      invalidateAiDm(queryClient, campaignId);
      setToolsOpen(false);
    } catch (err) {
      setLifecycleError(
        err instanceof ApiError && err.message ? err.message : t('table.lifecycleFailed'),
      );
    } finally {
      setLifecycleBusy(false);
    }
  }

  // #1501 — reset the undo-lever state whenever the page switches to a different campaign.
  // AiTablePage stays mounted across a campaign switch (same route, different :campaignId — see
  // router.tsx), so without this the seeded flag, seen chain id, open snackbar, and busy/error
  // state from the PREVIOUS table survive. The newly-opened table's pre-existing lever would
  // immediately pop a stale undo the DM never asked for (or a stale snackbar would post to the
  // wrong campaign). Declared before the lever effect so it runs first on the switch render. A
  // first visit is unaffected: the refs already start false/null and the state is already clear.
  useEffect(() => {
    undoLeverSeededRef.current = false;
    seenUndoChainRef.current = null;
    setUndoSnackbar(null);
    setUndoError(null);
    setUndoBusy(false);
    setToolsOpen(false);
    setTakeoverError(null);
    setApprovalFailures([]);
    setSceneField('');
    setInput('');
  }, [campaignId]);

  // #1501 — when the seat arms a NEW reversible action (after the first session load), surface the
  // standard UndoSnackbar so a DM has the same one-click "X — Undo" affordance every soft-delete in
  // the app offers. The decision (including seeding the "seen" chain id from the first loaded
  // session so a lever that pre-existed on mount doesn't pop a stale undo) lives in `nextUndoLeverState`.
  useEffect(() => {
    const commit = session?.lastUndoableCommit ?? null;
    const step = nextUndoLeverState({
      sessionFetched: sessionQuery.isFetched,
      seeded: undoLeverSeededRef.current,
      commit,
      seenChainId: seenUndoChainRef.current,
    });
    undoLeverSeededRef.current = step.seeded;
    seenUndoChainRef.current = step.seenChainId;
    if (step.pop) {
      setUndoSnackbar(step.pop);
    }
    // `campaignId` is a dep so this re-runs on a table switch. AiTablePage stays mounted across a
    // /c/:id/table change, and the reset effect above clears the seeded flag on the switch — so
    // without re-running here, a switch BACK to a table whose session is already cached with
    // nothing armed (data deps unchanged) would leave `seeded` false and the next armed action
    // would be absorbed as already-seen (no snackbar) — #1501 review.
  }, [campaignId, session?.lastUndoableCommit, sessionQuery.isFetched]);

  /** Rejects unless this press undid the action: UndoSnackbar says "done" when this resolves. */
  async function undoAiAction(): Promise<void> {
    if (campaignId === undefined) return;
    if (undoBusy) throw new Error('Another undo is still running.');
    // A newer action's message can appear while this runs; only the one shown now may close.
    const closing = undoSnackbar?.chainId;
    const closeMessage = () => setUndoSnackbar((shown) => (shown?.chainId === closing ? null : shown));
    setUndoBusy(true);
    setUndoError(null);
    try {
      await api.post(`${API}/campaigns/${campaignId}/ai-dm/undo`);
      invalidateAiDm(queryClient, campaignId);
      if (undoCampaignRef.current !== campaignId) throw new Error('The campaign is no longer on screen.');
      closeMessage();
      setToolsOpen(false);
    } catch (err) {
      // A 404 means the server has nothing left to undo (already reversed or superseded) — it is
      // the authority, so the cached session MUST be refetched or the header control keeps offering
      // a reversal that fails every time. Any other failure is surfaced so the DM knows the AI's
      // action was NOT reversed (issue #1501 review). The 404-refetch rule lives in the pure
      // helper so it is unit-testable (mirrors nextUndoLeverState / aiDmPauseRequest).
      const outcome = resolveUndoPostError(
        err instanceof ApiError ? err.status : undefined,
        translateApiError(err, t) || t('table.undoAiFailed'),
      );
      const onScreen = undoCampaignRef.current === campaignId;
      if (onScreen && outcome.dismissSnackbar) closeMessage();
      if (outcome.invalidateSession) invalidateAiDm(queryClient, campaignId);
      if (onScreen && outcome.errorMessage) setUndoError(outcome.errorMessage);
      throw err;
    } finally {
      if (undoCampaignRef.current === campaignId) setUndoBusy(false);
    }
  }

  async function onTogglePause() {
    if (campaignId === undefined) return;
    // #1501 — the strict /pause DTO needs { paused }; see aiDmPauseRequest.
    const { action, body } = aiDmPauseRequest(paused);
    setPauseBusy(true);
    setPauseError(null);
    try {
      await api.post(`${API}/campaigns/${campaignId}/ai-dm/${action}`, body);
      invalidateAiDm(queryClient, campaignId);
    } catch {
      setPauseError(t('table.pauseFailed'));
      // It may have been refused because someone has just paused the whole table.
      invalidateTableSafety(queryClient, campaignId);
    } finally {
      setPauseBusy(false);
    }
  }

  async function onRequestTakeover() {
    if (campaignId === undefined) return;
    setTakeoverBusy(true);
    setTakeoverError(null);
    try {
      await api.post(`${API}/campaigns/${campaignId}/ai-dm/request-takeover`, {});
      invalidateAiDm(queryClient, campaignId);
    } catch (err) {
      setTakeoverError(translateApiError(err, t));
    } finally {
      setTakeoverBusy(false);
    }
  }

  /**
   * Flip the device grant (#573).
   *
   * Turning it ON writes what is already on screen, so the control takes effect at once
   * rather than only from the next narration delta. Turning it OFF purges inside
   * {@link setTranscriptRemember} — "don't keep this on my device" has to mean the copy
   * that is already there, not just future ones.
   */
  function onToggleRememberTranscript() {
    if (viewerId === null) return;
    const next = !rememberTranscript;
    setTranscriptRemember(viewerId, next);
    setRememberTranscript(next);
    if (next && campaignId !== undefined && transcriptOwnerRef.current === transcriptOwnerKey) {
      saveTranscript(viewerId, campaignId, transcript);
    }
  }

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

  const addRulesAnswer = (query: string, answer: string) =>
    dispatch({ type: 'localSystem', variant: 'rules', text: answer, data: { query } });

  const statusKey: 'idle' | 'narrating' | 'paused' | 'human' | 'collaborative' = streaming
    ? 'narrating'
    : paused
      ? 'paused'
      : humanControl
        ? 'human'
        : collaborative
          ? 'collaborative'
          : 'idle';
  const statusLabel = {
    idle: t('table.seatIdle'),
    narrating: t('table.seatNarrating'),
    paused: t('table.seatPaused'),
    human: t('table.seatHumanControl'),
    collaborative: t('table.seatCollaborative'),
  }[statusKey];
  // A player learns that something waits, and no more. A DM has the changes themselves on the page.
  const playerWaits = waitingForDm && !isDm && !paused && !humanControl;

  const aiHeld = tableHeld && paused;
  const errorLines = [pauseError, undoError, lifecycleError, takeoverError, approval.problem].filter((line) => line !== null);
  const canChangePhase = canCompose && phase !== 'greeting' && phase !== 'wrap_up';
  // From the server's own lever list. It is a request, for a DM too: a DM then grants it.
  const canRequestTakeover = canCompose && !humanControl && (session?.levers ?? []).includes('request_takeover');

  // Most urgent first. The server can hold several of these at once.
  const ladder = session && {
    campaignId: campaignId!,
    session,
    isDm,
    canAct: canCompose,
    myUserId: me ? String(me.user.id) : null,
    onRulesAnswer: addRulesAnswer,
  };
  const waiting: WaitingItem[] = [];
  if (ladder && (humanControl || (session.state === 'awaiting_players' && session.stuck))) {
    waiting.push({
      key: 'stopped',
      label: humanControl ? t('table.waiting.human') : t('table.waiting.stopped'),
      panel: <StuckLadder section="stopped" {...ladder} />,
    });
  }
  // #1558 — nothing renders while the queue is empty, so its appearing is itself the signal. But an
  // answer that failed is still said when it was the last one waiting (#2292).
  if (isDm && (changesWaiting || approvalFailures.some((failure) => failure.campaignId === campaignId))) {
    waiting.push({
      key: 'approvals',
      label: t('table.waiting.approvals'),
      count: changesWaiting || undefined,
      panel: (
        <ToolConfirmationsPanel
          campaignId={campaignId}
          isDm={isDm}
          fightOnScreen={fightLinks.length === 1 ? fightLinks[0].id : undefined}
          failures={approvalFailures}
          onFailures={setApprovalFailures}
        />
      ),
    });
  }
  if (ladder && isDm && !humanControl && session.takeoverRequestedBy) {
    waiting.push({ key: 'takeover', label: t('table.waiting.takeover'), panel: <StuckLadder section="takeover" {...ladder} /> });
  }
  if (ladder && session.vote && !session.vote.resolved) {
    waiting.push({ key: 'vote', label: t('table.waiting.vote'), panel: <StuckLadder section="vote" {...ladder} /> });
  }

  // Last, because nothing is held up by it.
  if (canGoOn) {
    waiting.push({ key: 'go-on', label: t('table.goOn.button'), panel: <GoOnOffer key={campaignId} campaignId={campaignId!} /> });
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
      {/* One row: who holds the seat, and the controls that must never be more than a press away.
          Everything else about the session is behind More. */}
      <div className="cf-ai-table__bar" role="group" aria-label={t('table.barLabel')}>
        <Chip variant={STATUS_VARIANT[playerWaits ? 'collaborative' : statusKey]}>
          {playerWaits ? t('table.waitingForDm') : statusLabel}
        </Chip>
        <p className="cf-ai-table__scene" title={session?.scene ?? undefined}>
          <span className="sr-only">{t('table.scene')}: </span>
          {session?.scene || t('table.noScene')}
        </p>
        {isDm && (
          <Btn
            ghost
            density="compact"
            onClick={onTogglePause}
            disabled={pauseBusy || aiHeld}
            aria-describedby={aiHeld ? 'ai-table-held' : undefined}
          >
            {paused ? t('table.resume') : t('table.pause')}
          </Btn>
        )}
        {canRequestTakeover && (
          <Btn
            ghost
            density="compact"
            onClick={() => void onRequestTakeover()}
            disabled={takeoverBusy}
          >
            {t('table.takeOver')}
          </Btn>
        )}
        <Btn
          ghost
          density="compact"
          onClick={() => setToolsOpen(true)}
          aria-haspopup="dialog"
          aria-expanded={toolsOpen}
          aria-label={t('table.moreLabel')}
          data-testid="ai-table-more"
        >
          {t('table.more')}
        </Btn>
        {fightLinks.map(fightLinkFor)}
      </div>

      {/* What needs an answer now. It takes only the height the story can spare, but always enough
          for each open item's first line and buttons (see `.cf-ai-table__need`). */}
      <div ref={alertsRef} className="cf-ai-table__alerts" data-testid="ai-table-alerts">
        {!toolsOpen && errorLines.map((line) => (
          <p key={line} role="alert" className="text-xs text-rose-400 m-0">{line}</p>
        ))}
        {/* For the button's description only: the pause banner above says it on screen. */}
        {aiHeld && <p id="ai-table-held" className="sr-only">{t('table.resumeHeld')}</p>}
        <AiTableWaiting items={waiting} />
        {phase !== 'active' && (
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-xs text-secondary m-0 flex-1 min-w-0" data-testid="ai-phase-note">
              {t(`table.phaseNote.${phase}`)}
            </p>
            {/* An ended session has one way forward, so it is not folded away. */}
            {canChangePhase && phase === 'ended' && (
              <Btn density="compact" onClick={() => void onLifecycle('start-session')} disabled={lifecycleBusy}>
                {t('table.startSession')}
              </Btn>
            )}
          </div>
        )}

        {/* #577: rulings the server could NOT trace to an authorized retrieval this turn. The
            transcript keeps every word the AI said; this labels the claims inside it, and lets a
            DM correct one into every later turn. One line until someone opens it. */}
        {campaignId !== undefined && <GroundingPanel campaignId={campaignId} isDm={isDm} collapsible />}
      </div>

      {/* Transcript — named log landmark with aria-live=off so token deltas
          never spam SRs. The sr-only mirror below owns polite additions. */}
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
                  campaignId={campaignId!}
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

      {/* #1077: polite log mirror — appends only finished entries (turn.end). */}
      <div
        {...NARRATION_LOG_LIVE_REGION}
        aria-label={t('table.narrationLogLabel')}
        className="sr-only"
        data-testid="ai-narration-log"
      >
        {narrationLogMirror.map((addition) => (
          <p key={addition.id}>
            {formatNarrationLogAddition(addition, {
              formatOutcome: (outcome) => t(`table.change.${outcome}`),
              formatDropped: () => t('table.unread.dropped'),
              // Same localized copy as the visible transcript (not English fallback).
              // Tool additions use their own spoken text (not system/info, which ignores `text`).
              formatSystem: (a) =>
                systemText(
                  {
                    id: a.id,
                    kind: 'system',
                    variant: a.variant,
                    text: a.text,
                    data: a.data,
                    at: '',
                  },
                  t,
                ),
            })}
          </p>
        ))}
      </div>

      {/* #1077: turn.start/end + composer lock/unlock — same status pattern as
          DraftWithAiButton / StuckLadder. */}
      <div
        {...NARRATION_STATUS_LIVE_REGION}
        className="sr-only"
        data-testid="ai-narration-status"
      >
        {a11yStatus}
      </div>

      {/* Composer */}
      {canCompose ? (
        <form onSubmit={onSubmit} className="cf-ai-table__composer" data-testid="ai-table-composer">
          {isDm && sceneField.trim() && (
            <p className="text-xs text-secondary m-0 truncate" data-testid="ai-table-scene-queued">
              {t('table.sceneQueued', { scene: sceneField.trim() })}
            </p>
          )}
          {/*
            #874 — Simplify / Recap / Repeat turn cue / Explain, as SHORTCUTS into the same
            freeform field below, never a replacement for it. Each button only fills `input`;
            nothing here submits, and nothing here narrows what the player may still type or
            edit before sending. Hidden while the composer itself is locked, matching the
            textarea's own disabled state below.
          */}
          {!locked && (
            <div
              id="ai-table-quick"
              className="cf-ai-table__quick"
              data-open={quickOpen}
              role="group"
              aria-label={t('table.quickActions.groupLabel')}
            >
              {(['simplify', 'recap', 'repeatCue', 'explain'] as const).map((action) => (
                <button
                  key={action}
                  type="button"
                  className="btn btn-secondary"
                  style={{ fontSize: 11.5, padding: '2px 8px' }}
                  disabled={submitting}
                  // APPENDS, never replaces — see appendQuickRequest's own comment for why.
                  onClick={() => setInput((current) => appendQuickRequest(current, t(`table.quickActions.${action}Text`)))}
                >
                  {t(`table.quickActions.${action}`)}
                </button>
              ))}
            </div>
          )}
          <div className="flex items-end gap-2">
            <Field
              idPrefix={AI_TABLE_PREFIX}
              name={AI_TABLE_FIELD.action}
              as="textarea"
              label={t('table.composerLabel')}
              className="field flex-1 min-w-0"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void onSubmit(e as unknown as FormEvent);
                }
              }}
              help={locked && lockReason ? lockReason : t(awaiting ? 'table.composerHelpAwaiting' : 'table.composerHelp')}
              placeholder={locked && lockReason ? lockReason : placeholder}
              disabled={locked || submitting}
              rows={2}
              minHeight={56}
              error={submitError}
              style={{ resize: 'none' }}
            />
            {/* Where the row of quick requests would cost the story its height (small windows),
                this opens it; elsewhere CSS shows the row and hides this. */}
            {!locked && (
              <button
                type="button"
                className="btn btn-secondary cf-ai-table__quick-toggle"
                aria-expanded={quickOpen}
                aria-controls="ai-table-quick"
                aria-label={t('table.quickActions.groupLabel')}
                title={t('table.quickActions.groupLabel')}
                onClick={() => setQuickOpen((open) => !open)}
              >
                <span aria-hidden="true">⋯</span>
              </button>
            )}
            <Btn type="submit" disabled={locked || submitting || !input.trim()}>
              {submitting ? t('table.sending') : t('table.send')}
            </Btn>
          </div>
        </form>
      ) : (
        <p className="text-xs text-center text-secondary py-2">{t('table.viewerHint')}</p>
      )}
      {toolsOpen && (
        <Dialog
          title={t('table.moreLabel')}
          titleId={toolsTitleId}
          titleAs="h2"
          onBackdropClick={() => setToolsOpen(false)}
          initialFocusRef={toolsCloseRef}
          dialogTestId="ai-table-tools"
          style={{ width: 'min(560px, 100%)' }}
          afterBody={(
            <div className="flex flex-col gap-4 min-h-0 overflow-y-auto">
              {errorLines.map((line) => (
                <p key={line} role="alert" className="text-xs text-rose-400 m-0">{line}</p>
              ))}
              <div className="flex items-start gap-3 flex-wrap">
                <div className="min-w-0 flex-1">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-secondary m-0">{t('table.scene')}</p>
                  <p className="text-sm m-0 mt-1">{session?.scene || t('table.noScene')}</p>
                  {session !== undefined && (
                    <p className="text-[11px] text-secondary m-0 mt-0.5">
                      {t('table.turnCount', { count: session.turnCount })}
                    </p>
                  )}
                </div>
                <BudgetMeter used={seat?.tokensUsed ?? 0} budget={seat?.tokenBudget ?? 0} />
              </div>
              {isDm && aiRunsGame(seat) && <ApprovalSwitch approval={approval} />}
              {isDm && (
                <Field
                  idPrefix={AI_TABLE_PREFIX}
                  name={AI_TABLE_FIELD.scene}
                  label={t('table.sceneFieldLabel')}
                  value={sceneField}
                  onChange={(e) => setSceneField(e.target.value)}
                  placeholder={t('table.sceneFieldPlaceholder')}
                  help={t('table.sceneFieldHelp')}
                  disabled={submitting}
                  optional
                />
              )}
              {fightLinks.map(fightLinkFor)}
              {/* #1043 — session lifecycle. Start Session is player+ (sitting down to play is a
                  table act); Wrap Up is DM-only (closing a session is a decision). Both are hidden
                  while a lifecycle turn is mid-flight rather than merely disabled, so nothing here
                  offers an action the server is about to 409, and a VIEWER never sees a button that
                  would 403.
                  #1501 — the undo lever is the server's `lastUndoableCommit`; it is hidden entirely
                  when there is nothing to reverse, so it never offers an action that would 404. */}
              {(canChangePhase || (isDm && session?.lastUndoableCommit)) && (
                <div className="flex gap-2 flex-wrap">
                  {canChangePhase && (
                    <Btn ghost onClick={() => void onLifecycle('start-session')} disabled={lifecycleBusy}>
                      {t('table.startSession')}
                    </Btn>
                  )}
                  {canChangePhase && isDm && phase !== 'ended' && (
                    <Btn ghost onClick={() => void onLifecycle('wrap-up')} disabled={lifecycleBusy}>
                      {t('table.wrapUp')}
                    </Btn>
                  )}
                  {isDm && session?.lastUndoableCommit && (
                    <Btn ghost onClick={() => void undoAiAction().catch(() => { /* shown as undoError */ })} disabled={undoBusy}>
                      {t('table.undoAiAction')}
                    </Btn>
                  )}
                </div>
              )}
              {session && (
                <StuckLadder
                  section="tools"
                  onDone={() => setToolsOpen(false)}
                  campaignId={campaignId!}
                  session={session}
                  isDm={isDm}
                  canAct={canCompose}
                  myUserId={me ? String(me.user.id) : null}
                  onRulesAnswer={addRulesAnswer}
                />
              )}
              {isDm && campaignId !== undefined && <CheckRequestPanel campaignId={campaignId} />}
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
              {/*
                #573 — the explicit device grant. OFF by default: the server owns the authoritative
                transcript and refetches it on every load, so keeping a copy in this browser buys a
                frame of earlier paint and costs a readable record of who said what at the table.
                On a shared device that trade is not ours to make silently, so the private option is
                the default and remembering is something the player asks for. Turning it back off
                purges what is already stored rather than only stopping future writes.
              */}
              <div className="flex items-start gap-2 px-1">
                <Toggle
                  checked={rememberTranscript}
                  disabled={viewerId === null}
                  onChange={onToggleRememberTranscript}
                  label={t('table.rememberTranscript')}
                  title={t('table.rememberTranscriptHelp')}
                  size={15}
                  className="mt-0.5"
                />
                <div className="min-w-0">
                  <span className="text-xs text-[var(--color-neutral-200)]">{t('table.rememberTranscript')}</span>
                  <p className="text-[11px] text-secondary">{t('table.rememberTranscriptHelp')}</p>
                </div>
              </div>
            </div>
          )}
          actions={(
            <Btn ref={toolsCloseRef} ghost onClick={() => setToolsOpen(false)}>{t('common.close')}</Btn>
          )}
        />
      )}
      {/* #1501 — the standard "X — Undo" affordance, offered to a DM the moment the AI commits a
          reversible action. The button behind More covers the case where this dismisses. */}
      {isDm && undoSnackbar && (
        <UndoSnackbar
          key={undoSnackbar.chainId}
          message={t('table.undoAiSnackbar', { action: undoSnackbar.actionName || t('table.undoAiAction') })}
          onUndo={undoAiAction}
          onExpire={() => setUndoSnackbar(null)}
          successMessage={t('table.undoAiDone')}
        />
      )}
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
  campaignId: number | undefined;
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
            {isDm && campaignId !== undefined && !showChecklist && (
              <Link to={`/c/${campaignId}/settings#ai-dm`} className="cf-btn inline-flex no-underline">
                {t('table.openSettings')}
              </Link>
            )}
          </div>
        )}
        {showTransparency && <AiTransparencyNote />}
      </Card>

      {(showChecklist || (error !== undefined && isDm)) && campaignId !== undefined && (
        <Card>
          <AiSetupChecklist campaignId={campaignId} isAdmin={isAdmin} />
        </Card>
      )}
    </div>
  );
}
