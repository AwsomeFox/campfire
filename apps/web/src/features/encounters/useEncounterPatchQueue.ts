import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { EncounterWithCombatants, FogState } from '@campfire/schema';
import { fogStatesEqual } from '@campfire/schema';
import { api, API, isStaleWrite } from '../../lib/api';
import { invalidateEncounter, queryKeys } from '../../lib/query';
import type { ActionErrorState } from './encounterActionError';
import { encounterPatchKey, isAdjacentDuplicateEncounterPatch, observedEncounterPatchRevision, preferNewerEncounterSnapshot, reconcileEncounterPatchResponse, rollbackEncounterPatchError, type QueuedEncounterPatch } from './encounterPatchQueue';
import { pendingFogForEncounter, type ScopedPendingFog } from './fogSyncState';
import { gridDefaultAttemptKey, missingGridDefaults } from './gridDefaults';

/**
 * Changes to the fight itself (map, grid, fog, templates, timer, visibility, links): they show at
 * once, are sent one after the other, and are taken back when the server refuses them. The page
 * must call this: a change that still waits is sent after the DM went to another fight.
 */
export function useEncounterPatchQueue({
  eid, encounter, canDmWrite, pendingEncounterPatches, activeEncounterIdRef, setActionError, reportError,
}: {
  eid: number;
  encounter: EncounterWithCombatants | null;
  canDmWrite: boolean;
  /** Changes without an answer yet. The page lays them over every read of the fight. */
  pendingEncounterPatches: MutableRefObject<Map<string, QueuedEncounterPatch>>;
  /** The fight on screen now, for answers that come after the DM went to another. */
  activeEncounterIdRef: MutableRefObject<number>;
  setActionError: (error: ActionErrorState) => void;
  reportError: (error: unknown) => void;
}) {
  const queryClient = useQueryClient();
  // #1589 — read from `attemptGridDefaults`, which can run from inside a mutation's
  // `onSettled` callback (see `gridDefaultRetryOnFree`) rather than only from render, so it
  // needs the CURRENT permission rather than whatever was in scope when that callback closure
  // was created.
  const canDmWriteRef = useRef(canDmWrite);
  canDmWriteRef.current = canDmWrite;
  const [encounterPatchConflict, setEncounterPatchConflict] = useState<string | null>(null);
  const [pendingFog, setPendingFog] = useState<ScopedPendingFog | undefined>(undefined);
  // Issue #1917: hoisted out of BattleMap's `pendingFog` JSX prop, which called this at the
  // call site on every render. `pendingFogForEncounter` itself already returns a referentially
  // stable value (either `undefined` or the SAME `pendingFog.fog` object already held in
  // state) — the useMemo here is a belt-and-braces guard against that invariant silently
  // breaking later, and documents the prop as intentionally stabilized for BattleMap's memo.
  const battleMapPendingFog = useMemo(() => pendingFogForEncounter(pendingFog, eid), [pendingFog, eid]);
  const lastLocalEncounterRevision = useRef(new Map<number, string>());

  // Battle map (issue #39): attach/clear the encounter's map image (DM only). Also the seam
  // for the VTT grid config + fog of war writes (issue #40) — all DM-only PATCHes to the
  // encounter; the SSE `encounter.updated` signal then propagates them to every other client.
  const encounterPatchQueue = useRef<Promise<void>>(Promise.resolve());
  const encounterPatchSequence = useRef(0);
  const gridDefaultAttempts = useRef(new Set<string>());
  // #1589 — a default-normalization attempt that DEDUPES against another in-flight PATCH
  // owning the same pending key (see `queueEncounterPatch` below) registers a wake-up here,
  // keyed by that pending key. The bug this fixes: the dedup branch returns before recording
  // any default-attempt intent, so nothing marked that a retry was still owed. The retry used
  // to happen to work anyway, but only because the OWNING request's optimistic write (when it
  // was itself a default attempt) diverged the query cache, and the eventual failure-driven
  // refetch — differing from that diverged cache — changed `encounter`'s object reference and
  // re-ran the effect below. When the owning request is a plain user edit instead (no
  // optimistic write) and fresh server truth already arrived showing the same missing fields
  // before that edit settles, the settle's own refetch reports THE SAME missing fields the
  // effect already saw: React Query's structural sharing keeps the same reference, the effect
  // never re-runs, and the retry is lost — permanently, for the life of the page. See
  // `attemptGridDefaults` below: it is invoked BOTH by the effect (on a real reference change)
  // and by this wake-up (the instant the pending key frees), so the retry no longer depends on
  // which of those two things happens to occur.
  const gridDefaultRetryOnFree = useRef(new Map<string, () => void>());
  const setMap = useMutation({
    mutationFn: ({
      encounterId,
      patch,
      expectedUpdatedAt,
    }: {
      encounterId: number;
      patch: Record<string, unknown>;
      queueId: string;
      pendingKey: string;
      defaultAttemptKey?: string;
      expectedUpdatedAt?: string;
    }) => api.patch<EncounterWithCombatants>(`${API}/encounters/${encounterId}`, { ...patch, expectedUpdatedAt }),
    onMutate: (variables) => {
      if (variables.encounterId !== activeEncounterIdRef.current) return;
      setActionError(null);
      setEncounterPatchConflict(null);
    },
    onError: (error, variables) => {
      if (variables.defaultAttemptKey) gridDefaultAttempts.current.delete(variables.defaultAttemptKey);
      if (variables.encounterId !== activeEncounterIdRef.current) return;
      if (isStaleWrite(error)) {
        if (!variables.defaultAttemptKey) {
          setEncounterPatchConflict('Another device saved a newer encounter version. Your edit was not applied; the latest encounter has been reloaded.');
        }
      } else reportError(error);
    },
    onSuccess: (updated, variables) => {
      lastLocalEncounterRevision.current.set(variables.encounterId, updated.updatedAt);
      queryClient.setQueryData<EncounterWithCombatants>(queryKeys.encounter(variables.encounterId), (current) =>
        preferNewerEncounterSnapshot(
          current,
          reconcileEncounterPatchResponse(updated, pendingEncounterPatches.current.values(), variables.queueId, variables.encounterId),
        ),
      );
    },
    onSettled: (_data, error, variables) => {
      const failedEntry = pendingEncounterPatches.current.get(variables.queueId);
      pendingEncounterPatches.current.delete(variables.queueId);
      if (error && failedEntry && !variables.defaultAttemptKey) {
        queryClient.setQueryData<EncounterWithCombatants>(queryKeys.encounter(variables.encounterId), (current) =>
          current
            ? rollbackEncounterPatchError(current, failedEntry, pendingEncounterPatches.current.values(), variables.encounterId)
            : current,
        );
      }
      if (!Array.from(pendingEncounterPatches.current.values()).some((entry) => entry.encounterId === variables.encounterId)) {
        lastLocalEncounterRevision.current.delete(variables.encounterId);
      }
      const hasLaterPendingFog = Array.from(pendingEncounterPatches.current.values()).some(
        (entry) => entry.encounterId === variables.encounterId && Object.prototype.hasOwnProperty.call(entry.patch, 'fog'),
      );
      // #1589 — wake a default attempt that deduped against this exact pending key, but ONLY
      // when the request that just settled was NOT itself a default attempt.
      //
      // A default attempt routinely dedupes against ITS OWN prior dispatch: its optimistic
      // write (below) changes the cached encounter, which re-runs the normalization effect
      // with data that now looks complete, which clears `gridDefaultAttempts`, so the NEXT
      // refetch showing the (still genuinely pending) real fields computes the identical
      // patch/attemptKey again and calls back in here — deduping against itself via the exact
      // pendingKey it is still occupying. If this settle-hook fired the wake unconditionally,
      // that self-dedup registration would fire the instant the original attempt succeeds,
      // racing ahead of the success invalidate below and its refetch: `attemptGridDefaults`
      // would run against cache that has not yet caught up with the write that just landed,
      // see the fields as still missing, and dispatch a genuine duplicate PATCH.
      //
      // A default attempt's own settle is already handled correctly without this hook: success
      // invalidates unconditionally (below) and the resulting fresh data drives the effect;
      // failure deliberately withholds invalidate so the retry waits for real server truth
      // (see the comment below). Restricting the wake to `error && !variables.defaultAttemptKey`
      // targets exactly the case #1589 is about: another, non-default write owned the key and
      // failed, leaving the retry dependent on this wake-up rather than a success refetch.
      const wake = gridDefaultRetryOnFree.current.get(variables.pendingKey);
      if (wake) gridDefaultRetryOnFree.current.delete(variables.pendingKey);
      if (wake && error && !variables.defaultAttemptKey) wake();
      if (!hasLaterPendingFog && Object.prototype.hasOwnProperty.call(variables.patch, 'fog')) {
        const settledFog = variables.patch.fog as FogState | null;
        setPendingFog((current) =>
          current?.encounterId === variables.encounterId && fogStatesEqual(current.fog, settledFog) ? undefined : current,
        );
      }
      // A failed default write keeps its optimistic intent until a poll/SSE refresh supplies
      // server truth. That fresh missing-field snapshot is what permits the next retry, rather
      // than mutation-render churn immediately creating an unbounded failure loop.
      if (!variables.defaultAttemptKey || !error) invalidateEncounter(queryClient, variables.encounterId);
    },
  });

  const attemptGridDefaultsRef = useRef<() => void>(() => {});

  const queueEncounterPatch = useCallback(
    (patch: Record<string, unknown>, defaultAttemptKey?: string): Promise<void> | false => {
      const pendingKey = `${eid}:${encounterPatchKey(patch)}`;
      if (isAdjacentDuplicateEncounterPatch(pendingEncounterPatches.current.values(), eid, pendingKey)) {
        // #1589 — dedup against the in-flight request that already owns this exact body. A
        // default-normalization attempt (`defaultAttemptKey` set) that loses this race must
        // still get its retry once the owning request frees the key — see the ref's doc
        // comment above for why the effect's own re-run cannot be trusted to do that alone.
        if (defaultAttemptKey) {
          gridDefaultRetryOnFree.current.set(pendingKey, () => attemptGridDefaultsRef.current());
        }
        return false;
      }
      const queueId = `${pendingKey}:${++encounterPatchSequence.current}`;
      const currentEncounter = queryClient.getQueryData<EncounterWithCombatants>(queryKeys.encounter(eid));
      const observedUpdatedAt = observedEncounterPatchRevision(
        pendingEncounterPatches.current.values(),
        eid,
        currentEncounter?.updatedAt,
      );
      const previousValues: Record<string, unknown> = {};
      if (currentEncounter) {
        for (const key of Object.keys(patch)) {
          previousValues[key] = (currentEncounter as Record<string, unknown>)[key];
        }
      }
      pendingEncounterPatches.current.set(queueId, { encounterId: eid, queueId, pendingKey, observedUpdatedAt, patch, previousValues });
      if (defaultAttemptKey) gridDefaultAttempts.current.add(defaultAttemptKey);

      // Make every encounter patch optimistic. Fog edits in particular need their cache value
      // to survive the next poll while the write is in flight; the version token below turns a
      // real remote collision into an explicit conflict rather than last-writer-wins.
      queryClient.setQueryData<EncounterWithCombatants>(queryKeys.encounter(eid), (current) =>
        current ? { ...current, ...patch } : current,
      );

      // Serialize local writes. Each queued patch reads the version only when it is about
      // to dispatch, after the preceding success has installed its returned revision in
      // the cache. Different fog bodies therefore cannot race each other with the same CAS
      // token and discard the later local edit as a false stale-write conflict.
      const queuedEncounterId = eid;
      const mutateQueuedPatch = setMap.mutateAsync;
      const queued = encounterPatchQueue.current
        .catch(() => undefined)
        .then(async () => {
          const expectedUpdatedAt = lastLocalEncounterRevision.current.get(queuedEncounterId) ?? observedUpdatedAt;
          await mutateQueuedPatch({ encounterId: queuedEncounterId, queueId, patch, pendingKey, defaultAttemptKey, expectedUpdatedAt });
        });
      encounterPatchQueue.current = queued.catch(() => undefined);
      return queued;
    },
    [eid, queryClient, setMap.mutateAsync, pendingEncounterPatches],
  );

  // #1589 — the single place that decides "is a grid default still missing, and have we not
  // already attempted it". Reads the QUERY CLIENT directly rather than a closed-over
  // `encounter` value, so it gives the same answer whether it runs from the effect below (on a
  // real data change) or from the `gridDefaultRetryOnFree` wake-up above (fired from inside a
  // mutation callback, where the component's own render-scoped `encounter` may be stale).
  const attemptGridDefaults = useCallback(() => {
    const current = queryClient.getQueryData<EncounterWithCombatants>(queryKeys.encounter(eid));
    if (!canDmWriteRef.current || !current || current.status === 'ended') return;
    const patch = missingGridDefaults(current);
    const encounterPrefix = `${current.id}:`;
    if (!patch) {
      for (const key of gridDefaultAttempts.current) {
        if (key.startsWith(encounterPrefix)) gridDefaultAttempts.current.delete(key);
      }
      return;
    }
    const attemptKey = gridDefaultAttemptKey(current.id, patch);
    if (gridDefaultAttempts.current.has(attemptKey)) return;
    queueEncounterPatch(patch, attemptKey);
  }, [eid, queryClient, queueEncounterPatch]);
  attemptGridDefaultsRef.current = attemptGridDefaults;

  // Fog of war (issue #40, phase 3) — replace the whole fog state (null clears it).
  const setEncounterFog = useCallback((fog: FogState | null) => {
    if (queueEncounterPatch({ fog })) setPendingFog({ encounterId: eid, fog });
  }, [eid, queueEncounterPatch]);

  // Issue #865: normalize placeholder grid defaults once per encounter + missing-field set.
  // This lives beside the mutation/cache boundary instead of inside BattleMap's render tree.
  //
  // #1589 — this is now ONE of two triggers for `attemptGridDefaults`, not the only one. This
  // effect catches a genuine data change (the common case); `gridDefaultRetryOnFree` (declared
  // above, by `queueEncounterPatch`) catches the case where the previous attempt deduped
  // against another in-flight request and the settle of THAT request is the only signal a
  // retry is owed — which does not always also produce a new `encounter` reference for this
  // effect to react to. See that ref's doc comment for the full mechanism.
  useEffect(() => {
    if (!canDmWrite || !encounter || encounter.status === 'ended') return;
    attemptGridDefaults();
  }, [encounter, canDmWrite, attemptGridDefaults]);
  return {
    queueEncounterPatch,
    encounterPatchSaving: setMap.isPending,
    encounterPatchConflict,
    setEncounterPatchConflict,
    battleMapPendingFog,
    setEncounterFog,
  };
}
