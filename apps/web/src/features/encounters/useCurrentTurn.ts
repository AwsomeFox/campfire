import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { CampaignEvent, Character, EncounterWithCombatants, TurnWorkspace as TurnWorkspaceData } from '@campfire/schema';
import { useAuth } from '../../app/auth';
import { api, API } from '../../lib/api';
import { prefersReducedMotion, scrollBehavior } from '../../lib/prefersReducedMotion';
import { invalidateCampaignCharacters, queryKeys } from '../../lib/query';
import type { TurnChangeBeatEvent } from './TurnChangeBeat';
import { tokenIdentityBackground } from './tokenIdentity';
import { detectSseTurnBeat, isStaleTurnBeatFrame, previousTurnBeatForFrame, shouldReconcileTurnBeatRead, type PendingPolledTurnBeat, type TurnBeatSnapshot } from './turnBeat';
import type { FightReads } from './useFightRead';
import { fightPageScrolls, scrollPanelBodyTo } from './vtt/cockpitScroll';
import { revealCockpitPanel } from './vtt/revealCockpitPanel';

const NO_CHARACTERS: Character[] = [];

/**
 * Whose turn it is, and the notice when that changes. The news comes from a live event, from a
 * read of the fight and from a read of the turn, in any order; each turn is announced once.
 * The fight page itself must call this: it stays mounted while another fight loads.
 */
export function useCurrentTurn({ cid, eid, encounter, charactersQuery, reads }: {
  cid: number;
  eid: number;
  encounter: EncounterWithCombatants | null;
  /** Who owns which character. */
  charactersQuery: Pick<UseQueryResult<Character[]>, 'data' | 'dataUpdatedAt' | 'isFetching'>;
  reads: FightReads;
}) {
  const queryClient = useQueryClient();
  const { me } = useAuth();
  const { encounterReadRevision, encounterReadRevisionRef, latestEncounterReadRef, turnBeatLoadWatermark } = reads;
  const characters = charactersQuery.data ?? NO_CHARACTERS;
  const currentCombatantId = useMemo(
    () => (encounter?.status === 'running' ? (encounter.currentCombatantId ?? undefined) : undefined),
    [encounter],
  );
  const currentCombatant = useMemo(
    () => (currentCombatantId != null ? encounter?.combatants.find((c) => c.id === currentCombatantId) : undefined),
    [encounter?.combatants, currentCombatantId],
  );

  const { data: turnWorkspace } = useQuery({
    queryKey: queryKeys.encounterTurn(eid),
    queryFn: () => api.get<TurnWorkspaceData>(`${API}/encounters/${eid}/turn`),
    enabled: encounter?.status === 'running',
    staleTime: 2_000,
  });

  const [turnBeat, setTurnBeat] = useState<TurnChangeBeatEvent | null>(null);
  const [turnPulse, setTurnPulse] = useState(false);
  const [turnOwnerFromEvent, setTurnOwnerFromEvent] = useState<{
    combatantId: number | null;
    isYourTurn: boolean;
  } | null>(null);
  const [turnOwnerPendingCombatantId, setTurnOwnerPendingCombatantId] = useState<number | null>(null);
  const [characterOwnershipRefreshPending, setCharacterOwnershipRefreshPending] = useState(false);
  const turnBeatSequence = useRef(0);
  const previousTurnBeatRef = useRef<TurnBeatSnapshot | null>(null);
  const pendingPolledTurnBeatRef = useRef<PendingPolledTurnBeat | null>(null);
  // Freshness revision for (re)deriving `previousTurnBeatRef` from the REST-fetched
  // `encounter` row (issue #2092). Starts at zero so the first successful load
  // establishes a silent baseline; `expectCatchUpRead` below
  // captures the last successful query-function revision before requesting a catch-up
  // read. The baseline only consumes a completed read newer than that revision,
  // including when TanStack Query structurally shares the same encounter object. Ordinary
  // polls may also repair an isolated missed frame, but only when their server-owned
  // `turnVersion` is strictly newer than this baseline. A paired refetch that races its
  // delivered SSE frame therefore cannot silently consume that frame or overwrite it later.
  const awaitingTurnBeatResyncRef = useRef<number | null>(0);
  const turnPulseTimerRef = useRef<number | null>(null);
  const ownedTurnFeedbackRef = useRef<number | null>(null);
  // A character.updated frame invalidates the ownership map, but React Query
  // deliberately retains its last successful data during the background fetch.
  // Keep a precise freshness watermark so an immediately following turn edge
  // cannot promote the previous owner from that stale map.
  const characterOwnershipPendingDataUpdatedAtRef = useRef<number | null>(null);

  useEffect(() => {
    const pendingDataUpdatedAt = characterOwnershipPendingDataUpdatedAtRef.current;
    if (
      pendingDataUpdatedAt == null
      || charactersQuery.isFetching
      || charactersQuery.dataUpdatedAt <= pendingDataUpdatedAt
    ) return;
    characterOwnershipPendingDataUpdatedAtRef.current = null;
    setCharacterOwnershipRefreshPending(false);
  }, [charactersQuery.dataUpdatedAt, charactersQuery.isFetching]);

  // Every campaign-character invalidation retains the previous successful
  // roster while its replacement loads. Mark that roster stale first so any
  // turn frame arriving in the gap cannot use a former owner's identity.
  const invalidateCampaignCharactersForOwnership = useCallback(() => {
    characterOwnershipPendingDataUpdatedAtRef.current = charactersQuery.dataUpdatedAt;
    // Neither the event-derived owner nor the retained /turn response is
    // authoritative while the roster that grants ownership is being replaced.
    // Gate their cues immediately; the completed roster read reauthorizes them.
    setCharacterOwnershipRefreshPending(true);
    setTurnOwnerFromEvent(null);
    setTurnOwnerPendingCombatantId(null);
    setTurnPulse(false);
    if (turnPulseTimerRef.current != null) window.clearTimeout(turnPulseTimerRef.current);
    invalidateCampaignCharacters(queryClient, cid);
  }, [charactersQuery.dataUpdatedAt, cid, queryClient]);

  // An owned turn can initially be a private pending beat, then promote once
  // the authorized roster and /turn workspace arrive. Keep the visual cues
  // tied to that one beat even if those reads cause several rerenders.
  const triggerOwnedTurnFeedback = useCallback((beatKey: number) => {
    if (ownedTurnFeedbackRef.current === beatKey) return;
    ownedTurnFeedbackRef.current = beatKey;
    if (!prefersReducedMotion()) {
      setTurnPulse(true);
      if (turnPulseTimerRef.current != null) window.clearTimeout(turnPulseTimerRef.current);
      turnPulseTimerRef.current = window.setTimeout(() => setTurnPulse(false), 700);
    }
    // A turn change must not pull a player away from an active form or dialog.
    const active = document.activeElement as HTMLElement | null;
    if (!active?.closest('form, [role="dialog"], input, textarea, select')) {
      if (fightPageScrolls()) {
        // Phone: bring it up inside the panel, but leave the page where it is. The player may
        // be on the map, dragging a token. The "you're up" notice shows wherever they are.
        revealCockpitPanel('turn-workspace', () => scrollPanelBodyTo('turn-workspace'));
        return;
      }
      // Reveal first. In the cockpit the workspace stays MOUNTED under whichever tab is
      // not showing, and the whole panel can be collapsed, so a bare `scrollIntoView()`
      // scrolled something invisible and left the player on an unrelated surface at the
      // exact moment their turn began.
      revealCockpitPanel('turn-workspace', () => {
        document.getElementById('turn-workspace')?.scrollIntoView({
          behavior: scrollBehavior(),
          block: 'nearest',
        });
      });
    }
  }, []);

  useEffect(() => {
    previousTurnBeatRef.current = null;
    pendingPolledTurnBeatRef.current = null;
    awaitingTurnBeatResyncRef.current = turnBeatLoadWatermark.readRevision;
    ownedTurnFeedbackRef.current = null;
    setTurnOwnerFromEvent(null);
    setTurnOwnerPendingCombatantId(null);
    setTurnBeat(null);
    setTurnPulse(false);
    if (turnPulseTimerRef.current != null) window.clearTimeout(turnPulseTimerRef.current);
  }, [eid, turnBeatLoadWatermark.readRevision]);

  // A loaded encounter is a silent baseline. This prevents opening an already
  // running encounter from replaying a turn-start beat, and (via
  // `awaitingTurnBeatResyncRef`, set by `expectCatchUpRead`
  // below) keeps the baseline current if the stream missed an intervening edge.
  // Ordinary polls can also update this silent baseline after a missed frame, but only
  // through the monotonic `turnVersion` check below (issue #2092).
  useEffect(() => {
    const completedRead = latestEncounterReadRef.current;
    if (!completedRead || completedRead.encounterId !== eid) return;
    const previous = previousTurnBeatRef.current?.encounterId === eid
      ? previousTurnBeatRef.current
      : null;
    const armedAfterReadRevision = awaitingTurnBeatResyncRef.current;
    if (!shouldReconcileTurnBeatRead(
      armedAfterReadRevision,
      completedRead.revision,
      previous?.turnVersion ?? null,
      completedRead.encounter.turnVersion,
    )) return;
    awaitingTurnBeatResyncRef.current = null;
    const readEncounter = completedRead.encounter;
    // Preserve the pre-poll comparison point for the one matching SSE revision. The
    // transaction commits before its post-commit event emission, so an ordinary poll can
    // legitimately observe the new turn first. Explicit load/reconnect resyncs remain
    // silent baselines and therefore do not create a pending visible edge.
    pendingPolledTurnBeatRef.current = armedAfterReadRevision == null && previous != null
      ? { turnVersion: readEncounter.turnVersion, previous }
      : null;
    const current = readEncounter.currentCombatantId == null
      ? undefined
      : readEncounter.combatants.find((combatant) => combatant.id === readEncounter.currentCombatantId);
    const isYourTurn = current?.characterId != null
      && characters.some((character) => character.id === current.characterId && character.ownerUserId === String(me?.user.id ?? ''));
    previousTurnBeatRef.current = {
      encounterId: eid,
      combatantId: readEncounter.currentCombatantId,
      round: readEncounter.status === 'running' ? readEncounter.round : null,
      turnVersion: readEncounter.turnVersion,
      isYourTurn,
    };
  }, [eid, encounterReadRevision, latestEncounterReadRef, characters, me?.user.id]);
  useEffect(() => () => {
    if (turnPulseTimerRef.current != null) window.clearTimeout(turnPulseTimerRef.current);
  }, []);
  // Ending an encounter emits an encounter.updated frame rather than a turn edge.
  // Clear every transient turn signal here so a disabled /turn query cannot keep
  // a prior owned turn (including the hidden-tab title) alive after combat stops.
  useEffect(() => {
    if (encounter?.status === 'running') return;
    ownedTurnFeedbackRef.current = null;
    setTurnOwnerFromEvent(null);
    setTurnOwnerPendingCombatantId(null);
    setTurnBeat(null);
    setTurnPulse(false);
  }, [encounter?.status]);
  // Refresh /turn when the encounter poll observes a change that an SSE frame
  // might have missed. This supplies an authoritative owner result for the
  // hidden-tab title after reconnects as well as ordinary stream delivery.
  useEffect(() => {
    if (currentCombatantId === undefined) {
      // A missed SSE edge can leave a stale owned /turn result behind while a
      // same-round lair action clears the current combatant in the poll.
      // Clear the optimistic owner immediately, then refetch the workspace.
      setTurnOwnerFromEvent(null);
      setTurnOwnerPendingCombatantId(null);
    }
    void queryClient.invalidateQueries({ queryKey: queryKeys.encounterTurn(eid) });
  }, [currentCombatantId, eid, queryClient]);

  // The event path wins immediately (especially when it clears an owned
  // hidden-tab title), while a matching, later authoritative /turn result
  // repairs an optimistic positive after a missed SSE frame or reconnect.
  useEffect(() => {
    if (!turnWorkspace) return;
    if (characterOwnershipPendingDataUpdatedAtRef.current != null) return;
    if (turnOwnerPendingCombatantId != null) {
      if (turnWorkspace.current?.combatantId !== turnOwnerPendingCombatantId) {
        if (turnWorkspace.current?.combatantId === currentCombatantId) {
          setTurnOwnerPendingCombatantId(null);
        }
        return;
      }
      setTurnOwnerFromEvent({
        combatantId: turnOwnerPendingCombatantId,
        isYourTurn: turnWorkspace.isYourTurn,
      });
      setTurnOwnerPendingCombatantId(null);
      return;
    }
    if (turnWorkspace.current?.combatantId !== currentCombatantId) return;
    setTurnOwnerFromEvent({
      combatantId: currentCombatantId ?? null,
      isYourTurn: turnWorkspace.isYourTurn,
    });
  }, [charactersQuery.dataUpdatedAt, currentCombatantId, turnOwnerPendingCombatantId, turnWorkspace?.current?.combatantId, turnWorkspace?.isYourTurn]);

  // If the character list was still loading when an owned frame arrived, the
  // authoritative workspace can safely promote its already-visible ticker to
  // the one owned takeover once both reads identify the same combatant.
  useEffect(() => {
    if (
      !turnBeat?.pending
      || turnBeat.combatantId !== currentCombatantId
      || !currentCombatant
    ) return;
    const nextBeatKey = ++turnBeatSequence.current;
    setTurnBeat((previous) => previous?.pending && previous.combatantId === currentCombatant.id
      ? {
          ...previous,
          key: nextBeatKey,
          pending: false,
          name: currentCombatant.name,
          identityBackground: tokenIdentityBackground(currentCombatant),
        }
      : previous);
  }, [currentCombatant, currentCombatantId, turnBeat?.combatantId, turnBeat?.pending]);

  useEffect(() => {
    if (
      !turnWorkspace
      || !turnBeat
      || characterOwnershipPendingDataUpdatedAtRef.current != null
      || turnWorkspace.isYourTurn !== true
      || turnWorkspace.current?.combatantId !== currentCombatantId
      || turnBeat.combatantId !== currentCombatantId
      || turnBeat.kind === 'your-turn'
    ) return;
    const nextBeatKey = ++turnBeatSequence.current;
    triggerOwnedTurnFeedback(nextBeatKey);
    setTurnBeat((previous) => previous && previous.combatantId === currentCombatantId
      ? {
          ...previous,
          key: nextBeatKey,
          kind: 'your-turn',
          pending: false,
          name: currentCombatant?.name ?? previous.name,
          identityBackground: currentCombatant ? tokenIdentityBackground(currentCombatant) : previous.identityBackground,
        }
      : previous);
  }, [charactersQuery.dataUpdatedAt, currentCombatant, currentCombatantId, triggerOwnedTurnFeedback, turnBeat?.combatantId, turnBeat?.key, turnBeat?.kind, turnWorkspace?.current?.combatantId, turnWorkspace?.isYourTurn]);

  /** The live event that says whose turn it is now. */
  const onTurnChanged = useCallback(
    (event: Extract<CampaignEvent, { type: 'encounter.turn_changed' }>) => {
      const currentBaseline = previousTurnBeatRef.current?.encounterId === eid
        ? previousTurnBeatRef.current
        : null;
      // A backstop poll or a later stream frame may already have established a newer
      // server-owned revision. Ignore a delayed older frame before it can regress turn
      // ownership, title state, ticker feedback, or the comparison baseline.
      if (isStaleTurnBeatFrame(currentBaseline?.turnVersion ?? null, event.turnVersion)) return;
      const previous = previousTurnBeatForFrame(
        currentBaseline,
        pendingPolledTurnBeatRef.current,
        event.turnVersion,
      );
      // The SSE frame itself is the edge. It carries only viewer-safe ids;
      // the displayed name and identity colour come from this viewer's
      // already-authorized roster, never a new server payload.
      const combatant = event.currentCombatantId == null
        ? undefined
        : encounter?.combatants.find((candidate) => candidate.id === event.currentCombatantId);
      const ownerDataReady = charactersQuery.data !== undefined
        && !charactersQuery.isFetching
        && characterOwnershipPendingDataUpdatedAtRef.current == null;
      const rosterCombatantKnown = event.currentCombatantId == null || combatant != null;
      const isYourTurn = ownerDataReady && combatant?.characterId != null
        && characters.some((character) => character.id === combatant.characterId && character.ownerUserId === String(me?.user.id ?? ''));
      // Clear the hidden-tab prefix on the frame that ends an owned turn;
      // do not wait for the follow-up /turn refetch to settle. A character
      // frame received before its owner list or encounter roster is available
      // stays unknown so it cannot pin an incorrect negative result for the
      // rest of the turn.
      const ownerKnown = rosterCombatantKnown && (ownerDataReady || combatant?.characterId == null);
      setTurnOwnerFromEvent(ownerKnown ? {
        combatantId: event.currentCombatantId ?? null,
        isYourTurn,
      } : null);
      setTurnOwnerPendingCombatantId(ownerKnown ? null : event.currentCombatantId ?? null);
      const next: TurnBeatSnapshot = {
        encounterId: eid,
        combatantId: event.currentCombatantId ?? null,
        round: event.round ?? null,
        turnVersion: event.turnVersion ?? Math.max(previous?.turnVersion ?? 0, encounter?.turnVersion ?? 0),
        isYourTurn,
      };
      const kind = detectSseTurnBeat(previous, next);
      previousTurnBeatRef.current = next;
      pendingPolledTurnBeatRef.current = null;
      // Issue #2092: disarm any pending REST catch-up resync. A read revision records
      // when a response LANDED, not when the server captured it, so a catch-up GET
      // issued before this frame can still land after it and overwrite this newer
      // baseline with pre-turn state — after which the next edge is compared against a
      // stale baseline and is misread as a round wrap or dropped as a no-op. A live turn
      // frame is by construction at least as fresh as any GET already in flight, so once
      // one arrives there is nothing left for the catch-up read to establish.
      awaitingTurnBeatResyncRef.current = null;
      const tickerKind = previous?.round != null && next.round != null && next.round > previous.round
        ? 'round-wrap'
        : 'turn';
      // A lair action has no roster combatant, but a round-wrap still has
      // useful, non-secret feedback for every viewer.
      if (kind && (combatant || event.currentCombatantId != null || tickerKind === 'round-wrap')) {
        const beatKey = ++turnBeatSequence.current;
        setTurnBeat({
          key: beatKey,
          combatantId: event.currentCombatantId ?? null,
          pending: combatant == null && event.currentCombatantId != null,
          kind,
          tickerKind,
          name: combatant?.name ?? '',
          round: next.round,
          identityBackground: combatant ? tokenIdentityBackground(combatant) : 'var(--color-neutral-900)',
        });
        if (kind === 'your-turn' && combatant) {
          triggerOwnedTurnFeedback(beatKey);
        }
      } else if (kind) {
        // A same-round lair action has no viewer-safe name to announce.
        // Still replace the previous beat so an owned takeover cannot
        // outlive the turn that just ended.
        setTurnBeat(null);
      }
      // The paired encounter.updated frame has already invalidated the
      // encounter read; only the viewer-specific workspace needs refresh.
      void queryClient.invalidateQueries({ queryKey: queryKeys.encounterTurn(eid) });
    },
    [eid, queryClient, encounter?.combatants, encounter?.turnVersion, characters, charactersQuery.data, charactersQuery.isFetching, me?.user.id, triggerOwnedTurnFeedback],
  );

  /** After a gap in the live events: the next read of the fight is the new starting point, without a notice. */
  const expectCatchUpRead = useCallback(() => {
    awaitingTurnBeatResyncRef.current = encounterReadRevisionRef.current;
  }, [encounterReadRevisionRef]);

  /** Whether the notice may say that it is this person's own turn. */
  const isYourTurn = encounter?.status === 'running'
    && !characterOwnershipRefreshPending
    && turnOwnerPendingCombatantId == null
    && (turnOwnerFromEvent != null && turnOwnerFromEvent.combatantId === turnBeat?.combatantId
      ? turnOwnerFromEvent.isYourTurn
      : turnWorkspace?.current?.combatantId === currentCombatantId
        && turnWorkspace?.isYourTurn === true);

  return {
    currentCombatantId, currentCombatant, turnWorkspace, turnPulse, turnNotice: { beat: turnBeat, isYourTurn },
    onTurnChanged, expectCatchUpRead, invalidateCampaignCharactersForOwnership,
  };
}
