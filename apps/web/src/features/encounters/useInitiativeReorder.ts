import { useCallback, useEffect, useMemo, useState, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Combatant, EncounterWithCombatants } from '@campfire/schema';
import { useAnnounce } from '../../components/Announcer';
import { api, API } from '../../lib/api';
import { invalidateEncounter, queryKeys } from '../../lib/query';
import type { CombatantRowProps } from './combat/CombatantRow';
import { useCombatantDragReorder } from './combat/useCombatantDragReorder';
import { afterCombatantIdForMoveDown, afterCombatantIdForMoveUp, isAwaitingReorderResync, reorderMenuTargets, shouldArmReorderResyncLatch } from './combatantReorder';
import type { ActionErrorState } from './encounterActionError';

/**
 * Changes the turn order by hand: by dragging in the strip, by dragging in the list, or with the
 * menu of a row. All three send the same request and wait for the same things.
 */
export function useInitiativeReorder({
  eid, encounter, canDmWrite, riskyBlocked, reconcileBlocks, pendingCombatantIds, markCombatantPending, combatantRowRefs, activeEncounterIdRef, encounterReadRevisionRef, setActionError, reportError,
}: {
  eid: number;
  encounter: EncounterWithCombatants | null;
  canDmWrite: boolean;
  /** True while the page is not live. */
  riskyBlocked: boolean;
  /** True while the page looks up what became of a lost answer. */
  reconcileBlocks: boolean;
  pendingCombatantIds: ReadonlySet<number>;
  markCombatantPending: (combatantId: number, on: boolean) => void;
  combatantRowRefs: MutableRefObject<Map<number, HTMLElement>>;
  /** The fight on screen now, for an answer that comes after the DM went to another. */
  activeEncounterIdRef: MutableRefObject<number>;
  /** Counts the reads of the fight that the server has answered. */
  encounterReadRevisionRef: MutableRefObject<number>;
  setActionError: (error: ActionErrorState) => void;
  reportError: (error: unknown) => void;
}) {
  const { t } = useTranslation();
  const announce = useAnnounce();
  const queryClient = useQueryClient();
  /**
   * Issue #2116 — see `isAwaitingReorderResync`'s doc comment in `combatantReorder.ts` for
   * the full defect this gate closes, and why it is not gated on `encounterQuery.isFetching`
   * (true for any refetch, so it would silently swallow a completed drag).
   *
   * `reorderResyncArmedAt` is REACT STATE, not a ref (review round 2), so `isAwaitingReorderResyncNow`
   * below is reactive: `buildReorderControls`'s `busy` and `InitiativeStrip`'s `canReorder`
   * get a fresh value every render instead of silently swallowing an action on a control that
   * still LOOKED enabled.
   *
   * The clearing effect's dependency is `encounterDataUpdateCount` (defined below) — NOT
   * `encounterReadRevision` (round 5), NOT `encounter` itself (round 6), and NOT
   * `encounterQuery.dataUpdatedAt` (round 7, reopened as issue #2140). All three were tried and
   * all three failed:
   *
   * - Round 5's failure: `encounterReadRevisionRef`/`encounterReadRevision` are bumped by OUR
   *   OWN code, synchronously inside `queryFn`, BEFORE that function returns — strictly before
   *   TanStack's separate cache-update-and-notify step publishes the `encounter` a component
   *   renders. A render could see the bumped revision but the still-stale `encounter`.
   * - Round 6's failure: gating on `encounter`'s object REFERENCE changing gets stuck armed
   *   forever when a reorder fails without changing server state (the concrete case: the server
   *   rejects a move of the current combatant) — the follow-up GET returns a payload identical to
   *   what's cached, and `@tanstack/query-core`'s `replaceEqualDeep` (verified against its actual
   *   source: on a full deep-equal match it returns the OLD reference `a`, not the new one)
   *   preserves the OLD `encounter` reference, so an effect keyed on `encounter` never re-fires.
   * - Round 7's failure (issue #2140): `dataUpdatedAt` looked like it dodged both of the above —
   *   it advances on every completed fetch, independent of reference identity. But
   *   `@tanstack/query-core`'s `successState()` (verified against `query.js`) computes it as
   *   `dataUpdatedAt ?? Date.now()` — millisecond-resolution wall-clock time with NO uniqueness
   *   guarantee. Two accepted results landing in the same millisecond (this reorder's own
   *   `onSettled` invalidate-refetch racing an unrelated `encounter.updated` SSE refetch, for
   *   example) stamp an IDENTICAL value. React compares effect dependencies with `Object.is`; an
   *   unchanged dependency does not re-run the effect, so the gate stayed armed until some later,
   *   UNRELATED cache write happened to land in a different millisecond. Browsers that coarsen
   *   clock precision (Spectre mitigations) widen that collision window well past 1ms.
   *
   * (`replaceEqualDeep` also rules out comparing `encounter`'s reference against
   * `latestEncounterReadRef.current.encounter`, the raw pre-structural-sharing value `queryFn`
   * captured: on a genuine content change it returns neither the old reference nor that literal
   * new value, but a freshly reconstructed wrapper object, so that comparison would almost never
   * match even right after an authentic update.)
   *
   * `encounterDataUpdateCount` reads `queryClient.getQueryState(queryKeys.encounter(eid))
   * ?.dataUpdateCount` — `@tanstack/query-core`'s own per-query counter. Verified against
   * `query.js`'s `#dispatch` reducer: `dataUpdateCount: state.dataUpdateCount + 1` is applied
   * UNCONDITIONALLY inside the same `"success"` branch that publishes `data`/`dataUpdatedAt`, for
   * BOTH a real completed fetch (`Query#fetch`'s own `this.setData(data)`) and a local optimistic
   * `queryClient.setQueryData` write (`manual: true`, which skips only the `fetchStatus: "idle"`
   * reset a few lines down — the `dataUpdateCount` bump itself is not conditioned on `manual`).
   * Two properties follow directly from that reducer shape, and together they are exactly what
   * round 7 was missing:
   *
   * - It CANNOT collide: it is a plain integer incremented by exactly 1 on every accepted result,
   *   never re-derived from a clock. Two accepted results in the same millisecond still produce
   *   two DIFFERENT counter values, so `Object.is` always sees a change and the effect always
   *   re-runs — round 7's failure is structurally impossible here, not just less likely.
   * - It IS published atomically with `data`: `dataUpdateCount` and `data`/`dataUpdatedAt` are set
   *   by the SAME object spread inside the SAME reducer action, so they live on the identical
   *   `query.state` snapshot. `queryClient.getQueryState(...)` (below) reads that exact `state`
   *   object `useQuery`'s own observer builds `encounterQuery` from, so there is no path where one
   *   updates in an earlier render than the other — round 5's lead-the-render hazard cannot recur.
   *
   * `dataUpdateCount` is deliberately NOT read off `encounterQuery` itself: verified against
   * `queryObserver.js`'s `createResult`, it is used internally to derive `isFetchedAfterMount`
   * but is never copied into the `QueryObserverResult` `useQuery` returns. `queryClient.
   * getQueryState` is the only way to reach it, so that read happens once per render, right below,
   * and is passed into this effect's dependency array as a plain number.
   *
   * Like `dataUpdatedAt` before it, `encounterDataUpdateCount` ALSO advances on a local optimistic
   * write (see above) — so on its own it still does not distinguish a real GET from an optimistic
   * one. It doesn't need to: exactly as established at round 3, it is consulted here purely as a
   * "something in the query settled — go re-examine" WAKE-UP, never as the gating comparison
   * itself. The actual decision is still `encounterReadRevisionRef.current` (bumped ONLY by a
   * real, non-aborted GET inside `queryFn`, never by `setQueryData`) versus `reorderResyncArmedAt`,
   * unchanged since round 5. An optimistic write firing this effect still finds
   * `encounterReadRevisionRef` unchanged and leaves the gate armed — it just wakes the check, it
   * does not answer it.
   */
  const encounterDataUpdateCount = queryClient.getQueryState<EncounterWithCombatants>(queryKeys.encounter(eid))?.dataUpdateCount ?? 0;
  const [reorderResyncArmedAt, setReorderResyncArmedAt] = useState<number | null>(null);
  const isAwaitingReorderResyncNow = reorderResyncArmedAt !== null;
  useEffect(() => {
    if (reorderResyncArmedAt !== null && !isAwaitingReorderResync(reorderResyncArmedAt, encounterReadRevisionRef.current)) {
      setReorderResyncArmedAt(null);
    }
    // See the doc comment above for why `encounterDataUpdateCount` — not `encounterReadRevision`,
    // not `encounter`, and not `encounterQuery.dataUpdatedAt` — is the correct dependency here.
  }, [encounterDataUpdateCount, encounterReadRevisionRef, reorderResyncArmedAt]);

  /**
   * Manual initiative reorder (issue #1923) — drag (InitiativeStrip + roster) and the
   * accessible fallback menu both funnel through this one mutation. `expectedTurnVersion`
   * is passed explicitly at call time (not resolved from an outer closure) so a caller
   * that queued the request before a turn advance lands still sends the value IT last
   * rendered — the server's own CAS is what turns that into a 409, not a client guess.
   * A 409 (or any other failure) still refetches via `onSettled` below, so the roster
   * always re-renders server-authoritative order — the "refetch" half of "409 → refetch +
   * toast"; `reportError` below is the toast half.
   *
   * `encounterId` is threaded through the mutation variables for the same reason as
   * `expectedTurnVersion`, but the hazard it closes is sharper (issue #2116 review round 7):
   * this page is REUSED across encounters — the route has no `key={encounterId}`, so
   * navigating from encounter A to encounter B re-renders this same component instance
   * instead of remounting it. `useMutation`'s effect calls `observer.setOptions(options)` on
   * every render (`@tanstack/react-query`'s `useMutation.js`), and
   * `MutationObserver.setOptions` splices those newest options straight into the in-flight
   * `Mutation` instance whenever `state.status === 'pending'` (`@tanstack/query-core`'s
   * `mutationObserver.js`) — so `onSettled` below, if it closed over `eid`, would run with
   * whichever encounter happens to be on screen when the request FINISHES, not the one the
   * write actually belongs to. Reading `encounterId` from `variables` instead is safe: variables
   * are fixed as the argument to the mutation's one `execute()` call and are never subject to
   * that options swap (see `handleReorderDrop`'s call site, which passes the `eid` that was
   * active at the moment of the drag).
   */
  const reorderCombatant = useMutation({
    mutationFn: ({ combatantId, afterCombatantId, expectedTurnVersion, encounterId }: { combatantId: number; afterCombatantId: number | 'top'; expectedTurnVersion: number; encounterId: number }) =>
      api.post<Combatant>(`${API}/encounters/${encounterId}/combatants/${combatantId}/reorder`, { afterCombatantId, expectedTurnVersion }),
    onMutate: ({ combatantId }) => {
      setActionError(null);
      markCombatantPending(combatantId, true);
    },
    onSuccess: (updated) => {
      announce(t('encounters.reorder.announcement', 'Moved {{name}} in the initiative order.', { name: updated.name }));
    },
    onError: reportError,
    onSettled: (_data, _err, { combatantId, encounterId }) => {
      markCombatantPending(combatantId, false);
      // Only re-arm the resync latch when the write's encounter is STILL the one on screen —
      // see `shouldArmReorderResyncLatch`'s own doc comment (and this mutation's, above) for
      // why arming it for a write that belongs to an encounter the DM has since navigated away
      // from would spuriously disable the CURRENTLY DISPLAYED encounter's reorder affordances
      // for a drag it never made.
      if (shouldArmReorderResyncLatch(encounterId, activeEncounterIdRef.current)) {
        setReorderResyncArmedAt(encounterReadRevisionRef.current);
      }
      // Invalidate the encounter the write actually belongs to, not whatever `eid` this
      // callback's closure happens to carry — see the doc comment above. Invalidating a
      // currently-inactive query key just marks it stale for its next mount; it does not
      // force a refetch of an encounter the DM is no longer looking at.
      invalidateEncounter(queryClient, encounterId);
    },
  });
  useEffect(() => {
    // A stale baseline from the PREVIOUS encounter must not gate a drag on this one — see
    // `reorderResyncArmedAt`'s own doc comment.
    setReorderResyncArmedAt(null);
  }, [eid]);

  // Manual initiative reorder (issue #1923). `handleReorderDrop` is the single write
  // path both InitiativeStrip's drag and the roster's drag-handle/menu funnel through —
  // `encounter.turnVersion` is read HERE, at call time, not memoized into a stale
  // closure, so the CAS token sent is always the one this render actually showed the DM.
  const rosterOrderedIds = useMemo(() => encounter?.combatants.map((c) => c.id) ?? [], [encounter]);
  const canReorderCombatants = canDmWrite && encounter != null && encounter.status !== 'ended';
  const handleReorderDrop = useCallback(
    (combatantId: number, afterCombatantId: number | 'top') => {
      if (!encounter) return;
      // The sync/in-flight gate lives HERE rather than only on each entry point's
      // enabled-ness (#2074 review finding 3). `buildReorderControls` below already
      // withholds the roster row's drag handle and menu on exactly these conditions, but
      // `InitiativeStrip` was handed `canReorder={canEditEncounter}` — the DM/not-ended
      // check alone — and funnels into this same mutation, so during an SSE outage that
      // disabled every other conflict-prone write on the page a strip drag still went to
      // the server, and a second drag could start before the first was confirmed.
      // Gating the two entry points separately is what let them drift; gating the single
      // write path they share makes them agree by construction.
      // `reorderCombatant.isPending`, NOT `pendingCombatantIds.has(combatantId)`. A reorder is a
      // TOPOLOGY-wide write: it renumbers the whole roster. The per-row pending set is the right
      // granularity for an HP tick, which is why `buildReorderControls` uses it — but copying
      // that shape here meant dragging combatant B while A's reorder was still in flight sailed
      // past the guard, and both requests carried the SAME rendered `turnVersion`, so one came
      // back TURN_VERSION_MISMATCH instead of being prevented.
      //
      // `isAwaitingReorderResyncNow` (issue #2116, see that value's own doc comment):
      // `reorderCombatant.isPending` alone still leaves a window open between this
      // mutation's `onSettled` and its triggered refetch actually landing, during which a drag
      // would be authored against the pre-reorder roster.
      if (reconcileBlocks || riskyBlocked || reorderCombatant.isPending || isAwaitingReorderResyncNow) return;
      reorderCombatant.mutate({ combatantId, afterCombatantId, expectedTurnVersion: encounter.turnVersion, encounterId: eid });
    },
    // `reorderCombatant` covers `.isPending` — the mutation object is a new reference on each
    // status change, so the closure re-forms when pending flips. `isAwaitingReorderResyncNow`
    // is plain state (not a ref), so it MUST be listed here too, or a stale closure would keep
    // authoring drags against it after it flips. `eid` is read directly at the moment of the
    // drag (not resolved later) — see `reorderCombatant`'s own doc comment for why `onSettled`
    // must consult this captured value instead of its own closure.
    [encounter, reorderCombatant, reconcileBlocks, riskyBlocked, isAwaitingReorderResyncNow, eid],
  );
  const rosterDragReorder = useCombatantDragReorder({
    axis: 'y',
    orderedIds: rosterOrderedIds,
    // Issue #2084 finding 4: `reconcileBlocks`/`riskyBlocked` were already folded into
    // `buildReorderControls`' `busy` below (issue #2074 review finding 3), which
    // withholds `dragHandleProps` on the row — but withholding props off an ELEMENT
    // THAT STAYS MOUNTED only drops the DOM listeners; it never told this hook a
    // gesture already in flight had gone stale, so `gestureRef` stayed populated and
    // every later drag on every row was refused until reload. Folding the same gate
    // into `enabled` here lets the hook's own enabled-transition effect reset (and
    // release pointer capture on) an in-progress gesture directly, independent of
    // whatever the caller's props end up doing with `busy`. `isAwaitingReorderResyncNow`
    // (issue #2116) joins the same gate for the same reason: if the roster's resync arms
    // mid-gesture, an in-progress drag must be reset rather than left to complete and
    // author itself against the pre-reorder topology.
    enabled: canReorderCombatants && !reconcileBlocks && !riskyBlocked && !isAwaitingReorderResyncNow,
    elementsRef: combatantRowRefs,
    onDrop: handleReorderDrop,
  });
  const buildReorderControls = useCallback(
    (combatant: Combatant): CombatantRowProps['reorder'] => {
      if (!canReorderCombatants || !encounter) return null;
      const ids = rosterOrderedIds;
      const moveUpTarget = afterCombatantIdForMoveUp(ids, combatant.id);
      const moveDownTarget = afterCombatantIdForMoveDown(ids, combatant.id);
      return {
        canMoveUp: moveUpTarget !== null,
        canMoveDown: moveDownTarget !== null,
        onMoveUp: () => { if (moveUpTarget !== null) handleReorderDrop(combatant.id, moveUpTarget); },
        onMoveDown: () => { if (moveDownTarget !== null) handleReorderDrop(combatant.id, moveDownTarget); },
        menuTargets: reorderMenuTargets(encounter.combatants, combatant.id).map((c) => ({ id: c.id, name: c.name })),
        onMoveAfter: (afterCombatantId) => handleReorderDrop(combatant.id, afterCombatantId),
        dragHandleProps: rosterDragReorder.handleProps(combatant.id),
        isDragging: rosterDragReorder.draggingId === combatant.id,
        isDropTarget: rosterDragReorder.overId === combatant.id,
        // Issue #2074 review finding 3: reorder performs a write (POST .../reorder), so
        // it must consult the live-sync gate (`riskyBlocked`) the same way every other
        // write control on this row does — see CombatantRowProps.syncBlocked's own doc
        // ("EVERY control that performs a write must consult both"). Omitting it left the
        // drag handle and ReorderMenu draggable/clickable during an SSE outage that blocks
        // every other conflict-prone write on the row.
        //
        // Issue #2116 review round 2: `isAwaitingReorderResyncNow` must ALSO be here, not
        // just in `handleReorderDrop`'s guard — otherwise the drag handle and ReorderMenu
        // (move up/down, move after) stay visibly enabled while `reorderCombatant.isPending`
        // has cleared but the resync is still outstanding, so a click or completed drag is
        // silently swallowed by that guard with no feedback at all: exactly the "recoverable,
        // visible 409 traded for a silent no-op" trade the issue rejects for
        // `encounterQuery.isFetching`.
        busy: pendingCombatantIds.has(combatant.id) || reconcileBlocks || riskyBlocked || isAwaitingReorderResyncNow,
      };
    },
    [canReorderCombatants, encounter, rosterOrderedIds, handleReorderDrop, rosterDragReorder, pendingCombatantIds, reconcileBlocks, riskyBlocked, isAwaitingReorderResyncNow],
  );
  return { handleReorderDrop, buildReorderControls, isAwaitingReorderResyncNow };
}
