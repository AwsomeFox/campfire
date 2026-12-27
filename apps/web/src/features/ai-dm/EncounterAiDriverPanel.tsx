/**
 * Collapsible AI-DM driver dock on the encounter page (issue #427).
 *
 * Reuses the app-wide stream transcript from `useAiDmLiveActivity` (no second SSE
 * connection) and surfaces the Table's composer + stuck-ladder recovery controls in
 * context so supervising a Driver DM does not require leaving the combat tracker.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Character, Combatant, EncounterWithCombatants, DriverLastUndoableCommit } from '@campfire/schema';
import { api, API, ApiError, translateApiError } from '../../lib/api';
import { useAuth } from '../../app/auth';
import { queryKeys, useAiDmGoOn, useAiDmSession, useTableSafety, invalidateAiDm, invalidateTableSafety } from '../../lib/query';
import { aiDmPauseRequest } from './aiDmPause';
import { messageArrived, newClientRef, saveTranscript, speakerPrefix } from './transcript';
import { nextUndoLeverState, resolveUndoPostError } from './aiDmUndoLever';
import { isTranscriptRememberEnabled, setTranscriptRemember } from './transcriptPrivacy';
import { usePendingHydrate } from './usePendingHydrate';
import { StuckLadder } from './StuckLadder';
import { AiPathGuide } from './AiSetupChecklist';
import { GoOnOffer } from './GoOnOffer';
import { ToolConfirmationsPanel, type ConfirmationFailure } from './ToolConfirmationsPanel';
import { GroundingPanel } from './GroundingPanel';
import { systemText, TranscriptRow } from './AiDmTranscriptUi';
import { useAiDmLiveActivity } from './useAiDmLiveActivity';
import { resolveToolActivity } from './toolActivity';
import {
  followLatestAfterUserScroll,
  isFeedNearBottom,
  shouldScrollTranscriptToTailOnMount,
  unreadAfterFeedGrowth,
} from './feedScrollFollow';
import {
  NARRATION_LOG_LIVE_REGION,
  NARRATION_STATUS_LIVE_REGION,
  NARRATION_VISUAL_TRANSCRIPT,
  advanceNarrationLog,
  beginNarrationLogLive,
  formatNarrationLogAddition,
  nextComposerStatusAnnouncement,
  resolveComposerA11ySnapshot,
  type ComposerA11ySnapshot,
  type NarrationLogAddition,
  type NarrationLogCursor,
} from './narrationAccessibility';
import { useDisclosure } from '../../components/useDisclosure';
import { Btn, Card, Chip, EmptyState } from '../../components/ui';
import { Field } from '../../components/Field';
import { GameIcon } from '../../components/GameIcon';
import { Toggle } from '../../components/Toggle';
import { UndoSnackbar } from '../../components/UndoSnackbar';
import { UI_ICON_SIZE } from '../../lib/uiIcons';

export const ENCOUNTER_DRIVER_PANEL_ID = 'encounter-ai-driver-panel';

export function EncounterAiDriverPanel({
  campaignId,
  encounterId,
  encounter,
  isDm,
  canCompose,
}: {
  campaignId: number;
  encounterId: number;
  encounter: EncounterWithCombatants;
  isDm: boolean;
  canCompose: boolean;
}) {
  const { t } = useTranslation();
  const { me, ready: authReady, roleIn } = useAuth();
  const queryClient = useQueryClient();
  const liveActivity = useAiDmLiveActivity();
  const sessionQuery = useAiDmSession(campaignId);
  const session = sessionQuery.data;
  const canGoOn = useAiDmGoOn(campaignId, isDm);

  // #573 — the shared identity latch. `viewerId` is null until `/me` resolves, and every
  // transcript storage entry point is a no-op for a null viewer, so the privacy toggle has
  // nothing to leak before identity is established. Mirrors AiTablePage's latch.
  const pendingHydrate = usePendingHydrate({ ready: authReady, userId: me?.user.id ?? null });
  const viewerId = pendingHydrate.viewerId;

  const { open, buttonProps, regionProps } = useDisclosure({
    id: ENCOUNTER_DRIVER_PANEL_ID,
    regionLabel: t('encounters.driver.panelLabel'),
    focusManagement: true,
  });

  const transcript = liveActivity.transcript;
  const latestTranscript = useRef(transcript);
  latestTranscript.current = transcript;
  const dispatchTranscript = liveActivity.dispatchTranscript;
  const streaming = liveActivity.turnActive;

  const [input, setInput] = useState('');
  const [sceneField, setSceneField] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pauseError, setPauseError] = useState<string | null>(null);
  const [pauseBusy, setPauseBusy] = useState(false);
  // While the whole table is paused the server refuses to resume the AI alone.
  const tableHeld = useTableSafety(isDm ? campaignId : undefined).data?.active === true;
  useEffect(() => setPauseError(null), [tableHeld]);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);
  const [approvalFailures, setApprovalFailures] = useState<ConfirmationFailure[]>([]);
  // #1501 — the transient commit-undo lever. `undoSnackbar` holds the commit a fresh
  // snackbar is offering; `seenUndoChainRef` stops a reload that rehydrates a commit from
  // re-popping it. Mirrors AiTablePage so a DM supervising from the cockpit tab has the same
  // one-click "X — Undo" affordance `/table` offers, on the same commit-undo path.
  const [undoSnackbar, setUndoSnackbar] = useState<DriverLastUndoableCommit | null>(null);
  const seenUndoChainRef = useRef<string | null>(null);
  // `nextUndoLeverState` seeds `seenUndoChainRef` from the FIRST loaded session so a lever
  // that pre-existed when the DM opened the dock doesn't pop a stale undo; only actions armed
  // after mount pop. Sticky once set.
  const undoLeverSeededRef = useRef(false);
  // The campaign on screen, so that an undo that answers after a switch changes and says nothing.
  const undoCampaignRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    undoCampaignRef.current = campaignId;
  }, [campaignId]);
  // #573 — the explicit device grant for this viewer. Default false (the server is
  // authoritative and refetched on every load), re-read when identity settles or changes.
  const [rememberTranscript, setRememberTranscript] = useState(false);
  const [narrationStatus, setNarrationStatus] = useState('');
  const narrationLogCursorRef = useRef<NarrationLogCursor | null>(null);
  /** This panel was here while the story loaded, so what came in live meanwhile is news to its reader. */
  const waitedForStoryRef = useRef(false);
  const narrationOwnerRef = useRef('');
  const composerOwnerRef = useRef('');
  const composerA11yRef = useRef<ComposerA11ySnapshot | null>(null);
  const [narrationAnnouncements, setNarrationAnnouncements] = useState<NarrationLogAddition[]>([]);
  const displayNarrationAdditions = useCallback(
    (additions: NarrationLogAddition[]) => additions.map((addition) => {
      if (addition.kind !== 'tool' || !addition.name) return addition;
      return {
        ...addition,
        text: resolveToolActivity(
          {
            type: 'tool',
            campaignId,
            name: addition.name,
            isError: addition.isError === true,
            proposed: addition.proposed === true,
            ...(addition.encounterId !== undefined ? { encounterId: addition.encounterId } : {}),
            at: addition.at ?? '',
          },
          { campaignId, encounterId },
        ).label,
      };
    }),
    [campaignId, encounterId],
  );

  const charactersQuery = useQuery({
    queryKey: queryKeys.campaignCharacters(campaignId),
    queryFn: () => api.get<Character[]>(`${API}/campaigns/${campaignId}/characters`),
    enabled: open,
  });

  const myMembership = me?.memberships.find((m) => m.campaignId === campaignId);
  // The durable transcript is role-projected by the server. Match the activity provider's
  // ownership key so an immediate write when the privacy grant is enabled (below) lands under
  // the same projection the provider persists on every change.
  const effectiveRole = roleIn(campaignId);
  const myCharacter = charactersQuery.data?.find((c) => c.id === myMembership?.characterId);
  const memberName = me?.user.displayName || me?.user.username || t('table.you');
  const characterName = myCharacter?.name;
  // A player without a linked character can still speak as their member name. Only defer
  // attribution while resolving a real linked id, where sending early would lose the name.
  const playerAttributionPending = !isDm && myMembership?.characterId != null && (!charactersQuery.isFetched || charactersQuery.isError || !myCharacter);

  useLayoutEffect(() => {
    // Clear before paint: a role-projected transcript may change between renders, and the
    // live region must never briefly expose announcements from its prior owner.
    const owner = `${me?.user.id ?? ''}:${campaignId}:${liveActivity.mode ?? ''}:${isDm}:${myMembership?.role ?? ''}:${liveActivity.transcriptGeneration}`;
    if (narrationOwnerRef.current === owner) return;
    narrationOwnerRef.current = owner;
    narrationLogCursorRef.current = null;
    setNarrationAnnouncements([]);
    setNarrationStatus('');
    composerA11yRef.current = null;
    // A successful message POST can settle after this dock unmounts. Clearing this
    // owner marker makes that old continuation discard its local echo instead of
    // dispatching it into the Layout provider for the next campaign/viewer.
    return () => { narrationOwnerRef.current = ''; };
  }, [campaignId, isDm, liveActivity.mode, liveActivity.transcriptGeneration, me?.user.id, myMembership?.role]);

  useLayoutEffect(() => {
    // Transcript generation changes clear only narration mirrors. The composer is owned by
    // the campaign/viewer/role instead, so a same-owner transcript purge preserves a draft.
    const owner = `${me?.user.id ?? ''}:${campaignId}:${liveActivity.mode ?? ''}:${isDm}:${myMembership?.role ?? ''}`;
    if (composerOwnerRef.current === owner) return;
    composerOwnerRef.current = owner;
    setInput('');
    setSceneField('');
    setSubmitting(false);
    setSubmitError(null);
    setPauseBusy(false);
    setPauseError(null);
    setLifecycleBusy(false);
    setLifecycleError(null);
    setUndoBusy(false);
    setUndoError(null);
    setApprovalFailures([]);
    return () => { composerOwnerRef.current = ''; };
  }, [campaignId, isDm, liveActivity.mode, me?.user.id, myMembership?.role]);

  // #1501 — reset the commit-undo lever state whenever the campaign changes, so a stale
  // snackbar or seed from a prior table/session cannot carry over. Declared before the pop
  // effect so it runs first on a campaign switch, and the pop effect re-seeds afterwards.
  // Mirrors AiTablePage's campaign-keyed lever reset. (The broader owner reset above already
  // clears `undoBusy`/`undoError`; this one owns only the lever-specific state.)
  useEffect(() => {
    setUndoSnackbar(null);
    undoLeverSeededRef.current = false;
    seenUndoChainRef.current = null;
  }, [campaignId]);

  // #1501 — when the seat arms a NEW reversible action (after the first session load), surface
  // the standard UndoSnackbar on this surface too, so a DM in the cockpit tab gets the same
  // one-click "X — Undo" affordance `/table` offers. The seeding decision (including seeding
  // the "seen" chain id from the first loaded session so a lever that pre-existed on mount
  // doesn't pop a stale undo) lives in the pure `nextUndoLeverState` helper, shared with
  // AiTablePage. `campaignId` is a dep so this re-runs after the owner reset above clears the
  // seed on a campaign switch.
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
  }, [campaignId, session?.lastUndoableCommit, sessionQuery.isFetched]);

  // #573 — read the per-user device grant once identity settles, and re-read on an identity
  // change: it is per-user, so the previous account's answer must never carry over. The grant
  // is shared with `/table` (per-user-per-device, not per surface), so flipping it here governs
  // both surfaces' caches identically.
  useEffect(() => {
    setRememberTranscript(isTranscriptRememberEnabled(viewerId));
  }, [viewerId]);

  useEffect(() => {
    if (!liveActivity.transcriptFetched) {
      waitedForStoryRef.current = true;
      return;
    }
    if (narrationLogCursorRef.current === null) {
      const started = beginNarrationLogLive(
        transcript.entries,
        waitedForStoryRef.current ? liveActivity.preHydrationLiveEntryIds : new Set(),
      );
      waitedForStoryRef.current = false;
      narrationLogCursorRef.current = started.cursor;
      if (started.additions.length > 0) setNarrationAnnouncements((prev) => [...prev, ...displayNarrationAdditions(started.additions)]);
      return;
    }
    for (const id of liveActivity.oldEntryIds) narrationLogCursorRef.current.seenEntryIds.add(id);
    const advanced = advanceNarrationLog(transcript.entries, narrationLogCursorRef.current);
    narrationLogCursorRef.current = advanced.cursor;
    if (advanced.additions.length > 0) setNarrationAnnouncements((prev) => [...prev, ...displayNarrationAdditions(advanced.additions)]);
  }, [displayNarrationAdditions, liveActivity.oldEntryIds, liveActivity.preHydrationLiveEntryIds, liveActivity.transcriptFetched, transcript.entries]);

  const currentCombatantName = useMemo(() => {
    if (!encounter.currentCombatantId) return undefined;
    return encounter.combatants.find((c: Combatant) => c.id === encounter.currentCombatantId)?.name;
  }, [encounter.combatants, encounter.currentCombatantId]);

  const paused = session?.state === 'paused';
  const phase = session?.phase ?? 'active';
  const humanControl = session?.state === 'human_control';
  // #2232 — an AI problem never locks the box: the server accepts a new message, which also clears
  // the stuck state. Only the help text changes. (With no budget left, a message cannot help.)
  const awaiting = session?.state === 'awaiting_players' && session.stuck?.reason !== 'budget_exhausted';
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

  useEffect(() => {
    const next = resolveComposerA11ySnapshot(streaming, lockReason);
    const message = nextComposerStatusAnnouncement(composerA11yRef.current, next, {
      streaming: t('table.composerLockedStreaming'),
      ready: canCompose ? t('table.composerUnlocked') : t('table.narrationReady'),
    });
    composerA11yRef.current = next;
    if (message) setNarrationStatus(message);
  }, [canCompose, lockReason, streaming, t]);

  const placeholder =
    encounter.status === 'running'
      ? currentCombatantName
        ? t('table.composerPlaceholderTurn', { name: currentCombatantName })
        : t('table.composerPlaceholderCombat')
      : t('table.composerPlaceholder');

  const statusKey: 'idle' | 'narrating' | 'paused' | 'human' = streaming
    ? 'narrating'
    : paused
      ? 'paused'
      : humanControl
        ? 'human'
        : 'idle';
  const statusLabel = {
    idle: t('table.seatIdle'),
    narrating: t('table.seatNarrating'),
    paused: t('table.seatPaused'),
    human: t('table.seatHumanControl'),
  }[statusKey];

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || locked || submitting || playerAttributionPending) return;
    setSubmitting(true);
    setSubmitError(null);
    const clientRef = newClientRef();
    const submissionOwner = composerOwnerRef.current;
    const submissionGeneration = liveActivity.getTranscriptGeneration();
    const body: {
      input: string;
      scene?: string;
      characterId?: number;
      clientRef: string;
      characterName?: string;
      displayText: string;
    } = {
      input: `${speakerPrefix(memberName, characterName)} ${text}`,
      characterId: myMembership?.characterId ?? undefined,
      clientRef,
      characterName,
      displayText: text,
    };
    if (isDm && sceneField.trim()) body.scene = sceneField.trim();
    try {
      await api.post(`${API}/campaigns/${campaignId}/ai-dm/message`, body);
      if (
        composerOwnerRef.current !== submissionOwner
        || liveActivity.getTranscriptGeneration() !== submissionGeneration
      ) return;
      dispatchTranscript({ type: 'localPlayer', memberName, characterName, text, clientRef });
      setInput('');
      setSceneField('');
    } catch (err) {
      if (composerOwnerRef.current !== submissionOwner) return;
      if (messageArrived(latestTranscript.current, clientRef, err)) {
        setInput('');
        setSceneField('');
      } else {
        setSubmitError(translateApiError(err, t));
      }
    } finally {
      if (composerOwnerRef.current === submissionOwner) setSubmitting(false);
    }
  }

  async function onTogglePause() {
    // #1501 — the strict /pause DTO needs { paused }; see aiDmPauseRequest.
    const { action, body } = aiDmPauseRequest(paused);
    setPauseBusy(true);
    setPauseError(null);
    const owner = composerOwnerRef.current;
    try {
      await api.post(`${API}/campaigns/${campaignId}/ai-dm/${action}`, body);
      if (composerOwnerRef.current === owner) invalidateAiDm(queryClient, campaignId);
    } catch {
      if (composerOwnerRef.current === owner) setPauseError(t('table.pauseFailed'));
      // It may have been refused because someone has just paused the whole table.
      invalidateTableSafety(queryClient, campaignId);
    } finally {
      if (composerOwnerRef.current === owner) setPauseBusy(false);
    }
  }

  async function onLifecycle(action: 'start-session' | 'wrap-up') {
    setLifecycleBusy(true);
    setLifecycleError(null);
    const owner = composerOwnerRef.current;
    try {
      await api.post(`${API}/campaigns/${campaignId}/ai-dm/${action}`);
      if (composerOwnerRef.current === owner) invalidateAiDm(queryClient, campaignId);
    } catch (err) {
      if (composerOwnerRef.current === owner) setLifecycleError(
        err instanceof ApiError && err.message ? err.message : t('table.lifecycleFailed'),
      );
    } finally {
      if (composerOwnerRef.current === owner) setLifecycleBusy(false);
    }
  }

  /** Rejects unless this press undid the action: UndoSnackbar says "done" when this resolves. */
  async function onUndoAiAction() {
    if (undoBusy) throw new Error('Another undo is still running.');
    // A newer action's message can appear while this runs; only the one shown now may close.
    const closing = undoSnackbar?.chainId;
    const closeMessage = () => setUndoSnackbar((shown) => (shown?.chainId === closing ? null : shown));
    setUndoBusy(true);
    setUndoError(null);
    const owner = composerOwnerRef.current;
    try {
      await api.post(`${API}/campaigns/${campaignId}/ai-dm/undo`);
      // Dismiss the transient snackbar on success; the server cleared the lever, and the
      // session refetch drops `lastUndoableCommit` so the persistent header button follows.
      invalidateAiDm(queryClient, campaignId);
      if (undoCampaignRef.current !== campaignId) throw new Error('The campaign is no longer on screen.');
      closeMessage();
    } catch (err) {
      const outcome = resolveUndoPostError(
        err instanceof ApiError ? err.status : undefined,
        translateApiError(err, t) || t('table.undoAiFailed'),
      );
      // A 404 (already reversed / superseded) dismisses the snackbar — the server is the
      // authority, so the session is refetched too. Any other failure leaves it up.
      if (undoCampaignRef.current === campaignId && outcome.dismissSnackbar) closeMessage();
      if (outcome.invalidateSession) invalidateAiDm(queryClient, campaignId);
      if (composerOwnerRef.current === owner && outcome.errorMessage) setUndoError(outcome.errorMessage);
      throw err;
    } finally {
      if (composerOwnerRef.current === owner) setUndoBusy(false);
    }
  }

  /**
   * Flip the device grant (#573), mirroring AiTablePage. The grant is per-user-per-device
   * (not per surface), so it governs this dock's activity-scope cache exactly as it governs
   * `/table`'s table-scope cache; both are gated by the same `isTranscriptRememberEnabled`
   * check inside `saveTranscript`/`loadTranscript`. Turning it ON writes what is already on
   * screen at once — under the same role projection the activity provider uses — so the
   * control takes effect immediately rather than only from the next narration delta. Turning
   * it OFF purges this viewer's cached transcripts inside `setTranscriptRemember`.
   */
  function onToggleRememberTranscript() {
    if (viewerId === null) return;
    const next = !rememberTranscript;
    setTranscriptRemember(viewerId, next);
    setRememberTranscript(next);
    // Guard the immediate write with the same ownership check AiTablePage uses
    // (transcriptOwnerRef === transcriptOwnerKey): only persist if the panel
    // still owns this viewer/campaign/role/mode combo, so an identity or
    // campaign switch can't land a stale transcript under a new key.
    if (next && liveActivity.mode === 'driver' && effectiveRole !== null) {
      const owner = `${me?.user.id ?? ''}:${campaignId}:driver:${isDm}:${myMembership?.role ?? ''}`;
      if (composerOwnerRef.current === owner) {
        saveTranscript(viewerId, campaignId, transcript, 'activity', effectiveRole);
      }
    }
  }

  const transcriptRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const followLatestRef = useRef(true);
  const [followLatest, setFollowLatest] = useState(true);
  const [unreadBelow, setUnreadBelow] = useState(0);
  const prevEntryCountRef = useRef(transcript.entries.length);
  const transcriptMountScrollDoneRef = useRef(false);
  const ignoreScrollUnpinRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    transcriptMountScrollDoneRef.current = false;
    followLatestRef.current = true;
    setFollowLatest(true);
    setUnreadBelow(0);
    prevEntryCountRef.current = transcript.entries.length;
  }, [open, campaignId, encounterId, transcript.entries.length]);

  useEffect(() => {
    followLatestRef.current = followLatest;
  }, [followLatest]);

  const transcriptRevision = useMemo(() => {
    const last = transcript.entries[transcript.entries.length - 1];
    return `${transcript.entries.length}:${last?.id ?? ''}`;
  }, [transcript.entries]);

  useEffect(() => {
    if (!open) return;
    const prev = prevEntryCountRef.current;
    const next = transcript.entries.length;
    prevEntryCountRef.current = next;
    setUnreadBelow((unread) => unreadAfterFeedGrowth(unread, followLatestRef.current, prev, next));
  }, [open, transcript.entries.length]);

  const handleTranscriptScroll = useCallback(() => {
    if (ignoreScrollUnpinRef.current) return;
    const el = transcriptRef.current;
    if (!el) return;
    const near = isFeedNearBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
    const pin = followLatestAfterUserScroll(near);
    followLatestRef.current = pin;
    setFollowLatest((prev) => (prev === pin ? prev : pin));
    if (pin) setUnreadBelow(0);
  }, []);

  const pinTranscriptToTail = useCallback((el: HTMLDivElement) => {
    ignoreScrollUnpinRef.current = true;
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        ignoreScrollUnpinRef.current = false;
        const node = transcriptRef.current;
        if (node && followLatestRef.current) {
          node.scrollTop = Math.max(0, node.scrollHeight - node.clientHeight);
        }
      });
    });
  }, []);

  const syncTranscriptTailScroll = useCallback(() => {
    const el = transcriptRef.current;
    if (!el || transcript.entries.length === 0) return;
    const canScroll = el.scrollHeight > el.clientHeight + 1;
    if (!transcriptMountScrollDoneRef.current) {
      if (!canScroll) return;
      transcriptMountScrollDoneRef.current = true;
      if (
        shouldScrollTranscriptToTailOnMount(
          transcript.entries.length,
          el.scrollTop,
          el.scrollHeight,
          el.clientHeight,
        )
      ) {
        pinTranscriptToTail(el);
        followLatestRef.current = true;
        setFollowLatest(true);
        setUnreadBelow(0);
      }
      return;
    }
    if (!canScroll) return;
    if (followLatestRef.current) {
      setUnreadBelow(0);
      pinTranscriptToTail(el);
    }
  }, [pinTranscriptToTail, transcript.entries.length]);

  const jumpToLatest = useCallback(() => {
    followLatestRef.current = true;
    setFollowLatest(true);
    setUnreadBelow(0);
    const el = transcriptRef.current;
    if (el) pinTranscriptToTail(el);
    else bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [pinTranscriptToTail]);

  useLayoutEffect(() => {
    if (!open) return;
    const el = transcriptRef.current;
    if (!el) return;
    const sync = () => syncTranscriptTailScroll();
    sync();
    const raf = window.requestAnimationFrame(() => window.requestAnimationFrame(sync));
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => {
      window.cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [open, transcriptRevision, syncTranscriptTailScroll]);

  if (liveActivity.mode !== 'driver') return null;

  return (
    <Card density="default" className="flex flex-col gap-0 overflow-hidden" data-testid="encounter-ai-driver-panel">
      <div className="flex items-center gap-2 flex-wrap p-3 pb-2">
        <Btn
          type="button"
          ghost
          density="compact"
          className="text-sm font-semibold flex items-center gap-2"
          data-testid="encounter-ai-driver-toggle"
          {...buttonProps}
        >
          <GameIcon slug="campfire" size={UI_ICON_SIZE.sm} />
          {t('encounters.driver.toggle')}
          <Chip variant={statusKey === 'narrating' ? 'active' : statusKey === 'paused' ? 'private' : 'available'}>
            {waitingForDm && !isDm && !paused && !humanControl ? t('table.waitingForDm') : statusLabel}
          </Chip>
        </Btn>
        <div className="flex-1" />
        {canCompose && phase !== 'greeting' && phase !== 'wrap_up' && (
          <div className="flex gap-1.5">
            <Btn
              density="xs"
              ghost
              onClick={() => void onLifecycle('start-session')}
              disabled={lifecycleBusy}
            >
              {t('table.startSession')}
            </Btn>
            {isDm && phase !== 'ended' && (
              <Btn
                density="xs"
                ghost
                onClick={() => void onLifecycle('wrap-up')}
                disabled={lifecycleBusy}
              >
                {t('table.wrapUp')}
              </Btn>
            )}
            {isDm && session?.lastUndoableCommit && (
              <Btn
                density="xs"
                ghost
                onClick={() => void onUndoAiAction().catch(() => { /* shown as undoError */ })}
                disabled={undoBusy}
                title={t('table.undoAiAction')}
              >
                {t('table.undoAiAction')}
              </Btn>
            )}
          </div>
        )}
      </div>

      {(lifecycleError || undoError) && (
        <div className="px-3 pb-2" role="alert">
          {lifecycleError && <p className="text-xs text-rose-400 m-0">{lifecycleError}</p>}
          {undoError && <p className="text-xs text-rose-400 m-0">{undoError}</p>}
        </div>
      )}

      {open && (
        <div {...regionProps} className="flex flex-col gap-3 px-3 pb-3 min-h-0 border-t border-[var(--color-divider)] pt-3">
          {/*
            #1494 — pending AI tool confirmations, surfaced where a DM mid-encounter is actually
            looking when `begin_encounter` / `end_encounter` / `award_xp` fire. Reuses the
            app-wide confirmation queue (the same React Query key as the AI Table) and its SSE +
            GET recovery path — no second stream — so a confirmation queued on either surface
            resolves from either. The panel renders nothing for non-DMs or an empty queue, so its
            appearance is itself the signal; mounted first so a waiting decision is seen before
            the transcript scrolls it out of view.
          */}
          <ToolConfirmationsPanel
            campaignId={campaignId}
            isDm={isDm}
            fightOnScreen={encounterId}
            failures={approvalFailures}
            onFailures={setApprovalFailures}
          />
          {canGoOn && <GoOnOffer key={campaignId} campaignId={campaignId} />}
          <GroundingPanel campaignId={campaignId} isDm={isDm} />

          <AiPathGuide compact />

          <div className="flex flex-wrap items-center gap-2 justify-between">
            <p className="text-xs text-secondary m-0 truncate flex-1 min-w-0">
              {session?.scene ? (
                <>
                  <span className="font-semibold text-[var(--color-neutral-300)]">{t('table.scene')}: </span>
                  {session.scene}
                </>
              ) : (
                t('table.noScene')
              )}
            </p>
            {isDm && (
              <Btn
                density="xs"
                ghost
                className=""
                onClick={onTogglePause}
                disabled={pauseBusy || (tableHeld && paused)}
                aria-describedby={tableHeld && paused ? 'encounter-ai-held' : undefined}
              >
                {paused ? t('table.resume') : t('table.pause')}
              </Btn>
            )}
          </div>
          {pauseError && <p className="text-xs text-rose-400 m-0">{pauseError}</p>}
          {isDm && tableHeld && paused && (
            <p id="encounter-ai-held" className="text-xs text-secondary m-0">{t('table.resumeHeld')}</p>
          )}
          {phase !== 'active' && (
            <p className="text-xs text-secondary m-0" data-testid="encounter-ai-phase-note">
              {t(`table.phaseNote.${phase}`)}
            </p>
          )}
          {session && (
            <StuckLadder
              campaignId={campaignId}
              session={session}
              isDm={isDm}
              canAct={canCompose}
              myUserId={me ? String(me.user.id) : null}
              onRulesAnswer={(query, answer) =>
                dispatchTranscript({ type: 'localSystem', variant: 'rules', text: answer, data: { query } })
              }
            />
          )}

          <Card density="comfortable" flush className="relative flex flex-col min-h-[12rem] max-h-[min(40vh,22rem)] overflow-hidden">
            <div
              ref={transcriptRef}
              {...NARRATION_VISUAL_TRANSCRIPT}
              onScroll={handleTranscriptScroll}
              className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2"
              aria-label={t('encounters.driver.transcriptLabel')}
              aria-busy={streaming || undefined}
              tabIndex={0}
            >
              {transcript.entries.length === 0 ? (
                <EmptyState icon="campfire" title={t('table.emptyTitle')} hint={t('table.emptyHint')} />
              ) : (
                transcript.entries.map((entry) => (
                  <TranscriptRow
                    key={entry.id}
                    entry={entry}
                    campaignId={campaignId}
                    encounterId={encounterId}
                  />
                ))
              )}
              <div ref={bottomRef} />
            </div>
            {!followLatest && (
              <div className="absolute bottom-2 left-1/2 -translate-x-1/2 z-10">
                <Btn type="button" onClick={jumpToLatest} data-testid="encounter-driver-jump-latest">
                  {unreadBelow > 0
                    ? t('table.jumpToLatestUnread', { count: unreadBelow })
                    : t('table.jumpToLatest')}
                </Btn>
              </div>
            )}
          </Card>

          {/*
            #573 — the explicit device grant, mirroring `/table`. OFF by default: the server
            owns the authoritative transcript (role-projected and membership-gated on the read
            and the SSE broadcast, independently of this client) and refetches it on every load,
            so keeping a copy in this browser buys a frame of earlier paint and costs a readable
            record of who said what during the encounter. The grant is per-user-per-device, so it
            governs this surface's activity-scope cache exactly as it governs `/table`'s
            table-scope cache. Turning it back off purges what is already stored.
          */}
          <div className="flex items-start gap-2 px-1" data-testid="encounter-driver-remember-transcript">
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

          {canCompose ? (
            <form onSubmit={onSubmit} className="flex flex-col gap-2" data-testid="encounter-ai-driver-composer">
              {isDm && (
                <Field
                  idPrefix="encounter-driver"
                  name="scene"
                  label={t('table.sceneFieldLabel')}
                  value={sceneField}
                  onChange={(e) => setSceneField(e.target.value)}
                  placeholder={t('table.sceneFieldPlaceholder')}
                  help={t('table.sceneFieldHelp')}
                  disabled={submitting}
                  optional
                />
              )}
              <div className="flex items-end gap-2 flex-col sm:flex-row">
                <Field
                  idPrefix="encounter-driver"
                  name="action"
                  as="textarea"
                  label={t('table.composerLabel')}
                  className="field flex-1 min-w-0 w-full"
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
                  disabled={locked || submitting || playerAttributionPending}
                  rows={2}
                  minHeight={48}
                  error={submitError}
                  style={{ resize: 'none' }}
                />
                <Btn type="submit" disabled={locked || submitting || playerAttributionPending || !input.trim()} className="w-full sm:w-auto">
                  {submitting ? t('table.sending') : t('table.send')}
                </Btn>
              </div>
            </form>
          ) : (
            <p className="text-xs text-center text-secondary py-1 m-0">{t('table.viewerHint')}</p>
          )}
        </div>
      )}
      <div {...NARRATION_STATUS_LIVE_REGION} className="sr-only">{narrationStatus}</div>
      <div {...NARRATION_LOG_LIVE_REGION} aria-label={t('table.narrationLogLabel')} className="sr-only">
        {narrationAnnouncements.map((addition) => <p key={addition.id}>{formatNarrationLogAddition(addition, {
          formatOutcome: (outcome) => t(`table.change.${outcome}`),
          formatDropped: () => t('table.unread.dropped'),
          formatSystem: (systemAddition) => systemText({
            id: systemAddition.id,
            kind: 'system',
            variant: systemAddition.variant,
            text: systemAddition.text,
            data: systemAddition.data,
            at: '',
          }, t),
        })}</p>)}
      </div>
      {/* #1501 — the standard "X — Undo" affordance, offered to a DM the moment the AI commits
          a reversible action, mirroring `/table` on the same commit-undo path. The persistent
          header button above covers the case where this dismisses. Rendered outside the `open`
          gate so a DM can undo immediately even with the dock collapsed. */}
      {isDm && undoSnackbar && (
        <UndoSnackbar
          key={undoSnackbar.chainId}
          message={t('table.undoAiSnackbar', { action: undoSnackbar.actionName || t('table.undoAiAction') })}
          onUndo={onUndoAiAction}
          onExpire={() => setUndoSnackbar(null)}
          successMessage={t('table.undoAiDone')}
        />
      )}
    </Card>
  );
}
