import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useIsMutating, useQueryClient } from '@tanstack/react-query';
import type { Campaign, Combatant, EncounterWithCombatants } from '@campfire/schema';
import { isAmbiguousOutcome } from '../../lib/ambiguousMutation';
import { api, API } from '../../lib/api';
import { newOperationId, useKeyedMutation } from '../../lib/keyedMutation';
import { invalidateEncounter, queryKeys } from '../../lib/query';
import type { TargetDamageApplication } from './directDamage';
import type { ActionErrorState } from './encounterActionError';
import { diffHpFeedback, hpFeedbackSnapshot, sameHpFeedbackSnapshot, withOptimisticHpFeedbackTargets, type HpFeedbackEvent, type HpFeedbackSnapshot } from './hpFeedback';
import { hpPatchWithActor } from './hpLogActor';
import {
  applyOptimisticHpDelta,
  mergeOptimisticHpTargets,
  replayOptimisticHpDeltas,
  rollbackOptimisticHpTargets,
  type OptimisticHpDelta,
} from './optimisticHp';

type OptimisticHpQueue = {
  encounterId: number;
  base: EncounterWithCombatants | undefined;
  nextSequence: number;
  operations: Map<string, OptimisticHpDelta & { sequence: number; answered?: true }>;
};

/**
 * Changes of hit points in one fight: they show at once, are taken back when the server
 * refuses them, and appear as badges. One hook, because the queue, the area damage and the
 * badges read each other's state.
 */
export function useHitPointQueue({
  eid, encounter, campaign, isDm, turnAdvancePendingRef, setActionError, reportError, enterReconciling,
}: {
  eid: number;
  encounter: EncounterWithCombatants | null;
  campaign: Campaign | undefined;
  isDm: boolean;
  /** True while the turn is moving on: area damage then has to wait. */
  turnAdvancePendingRef: MutableRefObject<boolean>;
  setActionError: (error: ActionErrorState) => void;
  reportError: (error: unknown) => void;
  /** For a lost answer: holds the controls until the page has read what was saved. */
  enterReconciling: () => void;
}) {
  const queryClient = useQueryClient();
  const ruleSystem = campaign?.ruleSystem ?? null;
  const [bulkHpApplyPending, setBulkHpApplyPending] = useState(false);
  const bulkHpApplyPendingRef = useRef(false);
  /**
   * True from a hit the tap queue knows nothing of (area damage, typed or critical damage) until
   * no change is open any more. The queue's own sum would hide that hit.
   */
  const hitOutsideQueueRef = useRef(false);
  const hpFeedbackSnapshotRef = useRef<{ encounterId: number; combatants: Map<number, HpFeedbackSnapshot> } | null>(null);
  const bulkHpFeedbackOperationsRef = useRef(new Map<string, { targets: Set<number>; stale: Map<number, HpFeedbackSnapshot>; emitted: Set<number> }>());
  const nextHpFeedbackIdRef = useRef(0);
  const [hpFeedbackEvents, setHpFeedbackEvents] = useState<Array<HpFeedbackEvent & { id: number }>>([]);
  const appendHpFeedbackEvents = useCallback((events: readonly HpFeedbackEvent[]) => {
    if (events.length === 0) return;
    setHpFeedbackEvents((current) => [...current, ...events.map((event) => ({ ...event, id: nextHpFeedbackIdRef.current++ }))]);
  }, []);
  const appendOrUpgradeHpFeedbackCrit = useCallback((events: readonly HpFeedbackEvent[]) => {
    const criticalDamage = events.find((event) => event.kind === 'damage' && event.crit);
    if (!criticalDamage) {
      appendHpFeedbackEvents(events);
      return;
    }
    setHpFeedbackEvents((current) => {
      let index = -1;
      for (let candidate = current.length - 1; candidate >= 0; candidate -= 1) {
        const event = current[candidate];
        if (
          event.combatantId === criticalDamage.combatantId
          && event.kind === 'damage'
          && event.amount === criticalDamage.amount
        ) {
          index = candidate;
          break;
        }
      }
      if (index < 0) {
        return [...current, ...events.map((event) => ({ ...event, id: nextHpFeedbackIdRef.current++ }))];
      }
      return current.map((event, eventIndex) => eventIndex === index ? { ...event, crit: true } : event);
    });
  }, [appendHpFeedbackEvents]);
  useEffect(() => { setHpFeedbackEvents([]); hpFeedbackSnapshotRef.current = null; }, [eid]);
  useEffect(() => {
    if (!encounter) return;
    const previous = hpFeedbackSnapshotRef.current;
    if (previous?.encounterId !== encounter.id) {
      hpFeedbackSnapshotRef.current = { encounterId: encounter.id, combatants: hpFeedbackSnapshot(encounter.combatants) };
      return;
    }
    // A refetch can observe a committed earlier click while later plain-stepper clicks
    // remain in the optimistic ledger. The click emits its feedback at mutation time;
    // retain that predicted baseline for its targets so a 30 → 20 prediction followed
    // by a 25 server refetch does not look like +5 heal. Still diff non-targets so a
    // concurrent remote change remains visible while the local write is pending.
    const optimisticQueue = optimisticHpQueueRef.current;
    if (optimisticQueue.encounterId === eid && optimisticQueue.base && optimisticQueue.operations.size > 0) {
      const optimisticCombatants = replayOptimisticHpDeltas(
        optimisticQueue.base.combatants,
        [...optimisticQueue.operations.values()]
          .sort((a, b) => a.sequence - b.sequence)
          .map(({ combatantId, delta }) => ({ combatantId, delta })),
        ruleSystem,
        campaign?.customMechanicsProfile,
      );
      const pendingTargetIds = new Set([...optimisticQueue.operations.values()].map(({ combatantId }) => combatantId));
      const suppressedTargetIds = new Set([
        ...pendingTargetIds,
        ...[...bulkHpFeedbackOperationsRef.current.values()].flatMap((operation) => [...operation.targets]),
      ]);
      const events = diffHpFeedback(previous.combatants, encounter.combatants)
        .filter((event) => !suppressedTargetIds.has(event.combatantId));
      const nextSnapshot = withOptimisticHpFeedbackTargets(encounter.combatants, optimisticCombatants, pendingTargetIds);
      hpFeedbackSnapshotRef.current = { encounterId: encounter.id, combatants: nextSnapshot };
      appendHpFeedbackEvents(events);
      return;
    }
    if (bulkHpFeedbackOperationsRef.current.size > 0) {
      const pendingTargets = new Set([...bulkHpFeedbackOperationsRef.current.values()].flatMap((operation) => [...operation.targets]));
      for (const combatant of encounter.combatants) {
        const before = previous.combatants.get(combatant.id);
        if (pendingTargets.has(combatant.id) && before && !sameHpFeedbackSnapshot(before, combatant)) {
          for (const operation of bulkHpFeedbackOperationsRef.current.values()) if (operation.targets.has(combatant.id)) operation.stale.set(combatant.id, combatant);
        }
      }
      const events = diffHpFeedback(previous.combatants, encounter.combatants)
        .filter((event) => !pendingTargets.has(event.combatantId));
      const optimisticTargets = [...pendingTargets]
        .map((combatantId) => previous.combatants.get(combatantId))
        .filter((combatant): combatant is HpFeedbackSnapshot => combatant != null);
      hpFeedbackSnapshotRef.current = {
        encounterId: encounter.id,
        combatants: withOptimisticHpFeedbackTargets(encounter.combatants, optimisticTargets, pendingTargets),
      };
      appendHpFeedbackEvents(events);
      return;
    }
    const events = diffHpFeedback(previous.combatants, encounter.combatants);
    hpFeedbackSnapshotRef.current = { encounterId: encounter.id, combatants: hpFeedbackSnapshot(encounter.combatants) };
    appendHpFeedbackEvents(events);
  }, [appendHpFeedbackEvents, eid, encounter, ruleSystem]);
  useEffect(() => {
    if (hpFeedbackEvents.length === 0) return;
    const timeout = window.setTimeout(() => setHpFeedbackEvents([]), 1_080 + (hpFeedbackEvents.length - 1) * 120);
    return () => window.clearTimeout(timeout);
  }, [hpFeedbackEvents]);
  const hpFeedbackByCombatant = useMemo(() => {
    const byCombatant = new Map<number, Array<HpFeedbackEvent & { id: number }>>();
    for (const event of hpFeedbackEvents) {
      const events = byCombatant.get(event.combatantId) ?? [];
      events.push(event);
      byCombatant.set(event.combatantId, events);
    }
    return byCombatant;
  }, [hpFeedbackEvents]);
  const seedHpFeedbackSnapshot = useCallback((source: EncounterWithCombatants | undefined) => {
    if (source?.id !== eid) return;
    hpFeedbackSnapshotRef.current = { encounterId: eid, combatants: hpFeedbackSnapshot(source.combatants) };
  }, [eid]);

  // Optimistic HP steppers (issue #73) — the headline fix. onMutate writes the guessed HP
  // straight into the query cache so the click lands instantly (no round-trip wait, no
  // disabled control); onError rebuilds from committed state plus the recorded clicks;
  // onSettled reconciles
  // against server truth, but only once the *last* of a rapid burst on a creature settles so spamming
  // ±1 doesn't trigger a refetch storm.
  //
  // Issue #580: this is the mutation the double-damage bug lived in. `useKeyedMutation`
  // mints ONE operation id per click and reuses it across the automatic retry, so a
  // committed-but-lost response is replayed by the server rather than re-applied. Retry
  // is enabled only because the key is present — the two arrive together by construction.
  const HP_MUTATION_KEY = useMemo(() => ['encounter', eid, 'hpDelta'] as const, [eid]);
  const hpMutationCount = useIsMutating({ mutationKey: HP_MUTATION_KEY });
  const optimisticHpQueueRef = useRef<OptimisticHpQueue>({
    encounterId: eid,
    base: undefined,
    nextSequence: 0,
    operations: new Map(),
  });
  if (optimisticHpQueueRef.current.encounterId !== eid) {
    optimisticHpQueueRef.current = {
      encounterId: eid,
      base: undefined,
      nextSequence: 0,
      operations: new Map(),
    };
  }
  const replayPendingOptimisticHpDeltas = useCallback((rolledBackId?: number) => {
    const queue = optimisticHpQueueRef.current;
    if (queue.encounterId !== eid) return;
    const { base } = queue;
    if (!base) return;
    // `rolledBackId`, when given, is a combatant whose OWN operation was just
    // deleted from `queue.operations` (a failure) — it must still be merged so
    // its stale optimistic HP is rolled back, even though it is no longer a
    // live target. `replayOptimisticHpDeltas` above already recomputes it as a
    // pass-through of `base`'s untouched entry (no operation targets it after
    // the delete), which is the same value `ctx.previousCombatant` captured at
    // that operation's own onMutate — the authoritative pre-operation state,
    // not a re-derivation from a separately stale source.
    const targetIds = new Set([...queue.operations.values()].map(({ combatantId }) => combatantId));
    if (rolledBackId !== undefined) targetIds.add(rolledBackId);
    const recomputed = replayOptimisticHpDeltas(
      base.combatants,
      [...queue.operations.values()]
        .sort((a, b) => a.sequence - b.sequence)
        .map(({ combatantId, delta }) => ({ combatantId, delta })),
      ruleSystem,
      campaign?.customMechanicsProfile,
    );
    // Merge only the HP-owned fields for the targeted combatants onto the
    // freshest cached encounter. `base` can be older than a snapshot another
    // writer (next-turn seeding, an encounter PATCH response) has since
    // installed — not just at the encounter level (`turnVersion`,
    // `currentCombatantId`), but per combatant too (`turnState`, conditions,
    // ...). This replay has no business reverting either; only `hpCurrent`
    // and its siblings are its business.
    queryClient.setQueryData<EncounterWithCombatants>(queryKeys.encounter(eid), (current) =>
      current ? mergeOptimisticHpTargets(current, recomputed, targetIds) : current,
    );
  }, [eid, queryClient, ruleSystem, campaign?.customMechanicsProfile]);
  // A refetch while a tap is still being saved brings the server's number without that tap:
  // 20 → 15 → 20, and the DM taps again. Put the expected number back at once; the refetch after
  // the last answer shows the real one. If nothing differs, the cache keeps the same object, so
  // this does not run in circles.
  useLayoutEffect(() => {
    if (optimisticHpQueueRef.current.operations.size > 0 && !hitOutsideQueueRef.current) replayPendingOptimisticHpDeltas();
  }, [encounter, replayPendingOptimisticHpDeltas]);
  const hpDelta = useKeyedMutation({
    mutationKey: HP_MUTATION_KEY,
    mutationFn: ({
      combatantId,
      delta,
      actorId,
      damageType,
      saveOutcome,
      isCrit,
      damageDice,
      idempotencyKey,
    }: {
      combatantId: number;
      delta: number;
      actorId?: number;
      damageType?: string;
      saveOutcome?: 'full' | 'half';
      isCrit?: boolean;
      damageDice?: number;
      idempotencyKey: string;
    }) =>
      api.patch<Combatant>(
        `${API}/encounters/${eid}/combatants/${combatantId}`,
        hpPatchWithActor({ hpDelta: delta, damageType, saveOutcome, isCrit, damageDice, idempotencyKey }, actorId, combatantId, isDm),
      ),
    onMutate: async ({ combatantId, delta, damageType, saveOutcome, isCrit, damageDice, idempotencyKey }) => {
      setActionError(null);
      const queue = optimisticHpQueueRef.current;
      const optimisticOperation =
        damageType === undefined &&
        saveOutcome === undefined &&
        isCrit === undefined &&
        damageDice === undefined
          ? { combatantId, delta, sequence: queue.nextSequence++ }
          : undefined;
      if (!optimisticOperation) hitOutsideQueueRef.current = true;
      await queryClient.cancelQueries({ queryKey: queryKeys.encounter(eid) });
      const previous = queryClient.getQueryData<EncounterWithCombatants>(queryKeys.encounter(eid));
      const queuedBase = optimisticHpQueueRef.current;
      // Without an open tap the page's own number counts: the base can be older than that.
      const tapIsOpen = [...queuedBase.operations.values()].some((operation) => operation.combatantId === combatantId);
      const previousCombatant = queuedBase.encounterId === eid && queuedBase.base && tapIsOpen
        ? queuedBase.base.combatants.find((combatant) => combatant.id === combatantId)
        : previous?.combatants.find((combatant) => combatant.id === combatantId);
      // Defence data lives in the server's authoritative statblock.  Do not briefly
      // show an incorrect local HP total when damage rules are active; refetch settles it.
      if (
        previous &&
        optimisticOperation
      ) {
        if (queue.encounterId !== eid) return {};
        if (!queue.base) queue.base = previous;
        else if (!tapIsOpen && previousCombatant) {
          queue.base = {
            ...queue.base,
            combatants: [...queue.base.combatants.filter(({ id }) => id !== combatantId), previousCombatant],
          };
        }
        queue.operations.set(idempotencyKey, optimisticOperation);
        const optimisticCombatants = replayOptimisticHpDeltas(
          queue.base.combatants,
          [...queue.operations.values()]
            .sort((a, b) => a.sequence - b.sequence)
            .map(({ combatantId: pendingCombatantId, delta: pendingDelta }) => ({ combatantId: pendingCombatantId, delta: pendingDelta })),
          ruleSystem,
          campaign?.customMechanicsProfile,
        );
        const optimisticCombatant = optimisticCombatants.find((combatant) => combatant.id === combatantId);
        const feedbackBefore = hpFeedbackSnapshotRef.current?.encounterId === eid
          ? hpFeedbackSnapshotRef.current.combatants.get(combatantId)
          : previousCombatant;
        if (feedbackBefore && optimisticCombatant) {
          appendHpFeedbackEvents(diffHpFeedback(hpFeedbackSnapshot([feedbackBefore]), [optimisticCombatant]));
          const snapshot = hpFeedbackSnapshotRef.current;
          if (snapshot?.encounterId === eid) snapshot.combatants.set(combatantId, optimisticCombatant);
        }
        replayPendingOptimisticHpDeltas();
        return { encounterId: eid, optimisticOperationId: idempotencyKey, previousCombatant };
      }
      return { previousCombatant };
    },
    onSuccess: (combatant, vars, ctx) => {
      if (!vars.isCrit) return;
      if (!ctx?.previousCombatant) return;
      const before = ctx.previousCombatant;
      const observed = hpFeedbackSnapshotRef.current?.encounterId === eid
        ? hpFeedbackSnapshotRef.current.combatants.get(combatant.id)
        : undefined;
      const events = diffHpFeedback(hpFeedbackSnapshot([before]), [combatant], new Set([vars.combatantId]));
      // An own SSE/poll update can arrive before this mutation callback. In that case
      // normal feedback already rendered from the canonical diff; upgrade that exact
      // event instead of leaking a combatant-wide crit marker to another writer.
      if (observed && sameHpFeedbackSnapshot(observed, combatant)) {
        appendOrUpgradeHpFeedbackCrit(events);
        return;
      }
      if (observed && !sameHpFeedbackSnapshot(observed, before)) return;
      appendHpFeedbackEvents(events);
      if (observed) hpFeedbackSnapshotRef.current?.combatants.set(combatant.id, combatant);
    },
    onError: (err, vars, ctx) => {
      const queue = optimisticHpQueueRef.current;
      if (
        ctx?.encounterId === eid &&
        queue.encounterId === eid &&
        ctx.optimisticOperationId &&
        queue.operations.delete(ctx.optimisticOperationId)
      ) {
        // Pass the failed combatant's own id explicitly: it was just removed
        // from `queue.operations`, so it is no longer a live target, but its
        // now-invalid optimistic HP is still sitting in the cache and must be
        // merged back to its pre-operation value — not silently left stale.
        replayPendingOptimisticHpDeltas(vars.combatantId);
        seedHpFeedbackSnapshot(queryClient.getQueryData<EncounterWithCombatants>(queryKeys.encounter(eid)));
      }
      // An ambiguous failure must NOT be reported as a plain error: the optimistic HP was
      // just rolled back, but the server may in fact have applied it. Telling the DM "that
      // failed" invites a re-click that is a fresh intent and really would double the
      // damage. Hold the controls and re-read committed state instead.
      if (isAmbiguousOutcome(err)) enterReconciling();
      else reportError(err);
    },
    onSettled: (_combatant, _error, { combatantId, idempotencyKey }) => {
      // A response can already include a later write, so successful operations stay in
      // the replay ledger until no tap on that creature is open any more, instead of promoting
      // response data. Then the creature is read again, also while taps on others are open.
      const queue = optimisticHpQueueRef.current;
      if (queryClient.isMutating({ mutationKey: HP_MUTATION_KEY }) === 1) {
        if (queue.encounterId === eid) {
          queue.base = undefined;
          queue.nextSequence = 0;
          queue.operations.clear();
        }
        hitOutsideQueueRef.current = bulkHpApplyPendingRef.current;
        invalidateEncounter(queryClient, eid);
        return;
      }
      if (queue.encounterId !== eid) return;
      const operation = queue.operations.get(idempotencyKey);
      if (operation) operation.answered = true;
      const onCreature = [...queue.operations].filter(([, { combatantId: id }]) => id === combatantId);
      if (onCreature.some(([, { answered }]) => !answered)) return;
      for (const [id] of onCreature) queue.operations.delete(id);
      if (!hitOutsideQueueRef.current) invalidateEncounter(queryClient, eid);
    },
  });

  const applyHpDeltaBulk = useCallback(
    async (
      applications: readonly TargetDamageApplication[],
      delta: number,
      actorId?: number,
    ) => {
      if (applications.length === 0) return;
      // The ref changes synchronously before the first await, so a second Apply-to-all
      // cannot overlap this batch and clear the shared turn/HP gate prematurely.
      if (turnAdvancePendingRef.current || bulkHpApplyPendingRef.current) return;
      bulkHpApplyPendingRef.current = true;
      hitOutsideQueueRef.current = true;
      setBulkHpApplyPending(true);
      const targets = new Set(applications.map(({ combatantId }) => combatantId));
      const bulkOperationId = newOperationId();
      let previous: EncounterWithCombatants | undefined;
      try {
        setActionError(null);
        await queryClient.cancelQueries({ queryKey: queryKeys.encounter(eid) });
        previous = queryClient.getQueryData<EncounterWithCombatants>(queryKeys.encounter(eid));
        const hasDamageMetadata = applications.some(({ damage }) =>
          damage.damageType !== undefined ||
          damage.saveOutcome !== undefined ||
          damage.isCrit !== undefined ||
          damage.damageDice !== undefined
        );
        if (previous && !hasDamageMetadata) {
          const queue = optimisticHpQueueRef.current;
          const queuedCombatants = queue.encounterId === eid && queue.base && queue.operations.size > 0
            ? replayOptimisticHpDeltas(
                queue.base.combatants,
                [...queue.operations.values()].sort((a, b) => a.sequence - b.sequence).map(({ combatantId, delta: pendingDelta }) => ({ combatantId, delta: pendingDelta })),
                ruleSystem,
                campaign?.customMechanicsProfile,
              )
            : null;
          const queuedTargetIds = new Set([...queue.operations.values()].map(({ combatantId }) => combatantId));
          const pendingBaseline = queuedCombatants
            ? previous.combatants.map((combatant) => queuedTargetIds.has(combatant.id)
                ? queuedCombatants.find((queued) => queued.id === combatant.id) ?? combatant
                : combatant)
            : previous.combatants;
          const feedbackBaseline = hpFeedbackSnapshotRef.current?.encounterId === eid
            ? [...hpFeedbackSnapshotRef.current.combatants.values()]
            : pendingBaseline;
          const optimisticCombatants = pendingBaseline.map((c) =>
            targets.has(c.id) ? applyOptimisticHpDelta(c, delta, ruleSystem, campaign?.customMechanicsProfile) : c,
          );
          appendHpFeedbackEvents(diffHpFeedback(hpFeedbackSnapshot(feedbackBaseline), optimisticCombatants));
          const snapshot = hpFeedbackSnapshotRef.current;
          if (snapshot?.encounterId === eid) {
            for (const combatant of optimisticCombatants) {
              if (targets.has(combatant.id)) snapshot.combatants.set(combatant.id, combatant);
            }
          }
          // Merge only the HP-owned fields — for exactly the combatants this
          // write actually touched (this bulk apply's own targets, plus any
          // still-queued single-stepper targets folded into `pendingBaseline`
          // above) — onto the freshest cached encounter. `optimisticCombatants`
          // was built off the captured `previous`, so its non-HP fields (and
          // any OTHER combatant's fields) are stale; `current` wins for those.
          // See `mergeOptimisticHpTargets`. Apply-to-all is an HP mechanism and
          // has no business reverting turn fields, encounter-level or per-combatant.
          queryClient.setQueryData<EncounterWithCombatants>(queryKeys.encounter(eid), (current) =>
            current ? mergeOptimisticHpTargets(current, optimisticCombatants, new Set([...targets, ...queuedTargetIds])) : current,
          );
        }
        const feedbackOperation = { targets, stale: new Map<number, HpFeedbackSnapshot>(), emitted: new Set<number>() };
        bulkHpFeedbackOperationsRef.current.set(bulkOperationId, feedbackOperation);
        // Issue #580: one id for this apply-to-all, extended per target so each PATCH gets a
        // distinct key (the server fingerprints the payload, so one key cannot cover two
        // different combatants). This loop is a plain async function, not a TanStack
        // mutation, so it is not auto-retried and the retry hazard the keys guard does not
        // arise here — their value is that every resulting combat-log line carries the
        // operation id, so an AoE burst is identifiable as one action in the audit trail.
        // A DM manually re-running a half-failed apply-to-all still double-applies to the
        // targets that succeeded; making that safe needs a stable id on the pending-apply
        // itself and is deliberately left out of this change.
        const results = await Promise.all(applications.map(async ({ combatantId, damage }) => {
          const combatant = await api.patch<Combatant>(
            `${API}/encounters/${eid}/combatants/${combatantId}`,
            hpPatchWithActor(
              { hpDelta: delta, ...damage, idempotencyKey: `${bulkOperationId}:${combatantId}` },
              actorId,
              combatantId,
              isDm,
            ),
          );
          return { combatantId, damage, combatant };
        }));
        if (previous && hasDamageMetadata) {
          const snapshot = hpFeedbackSnapshotRef.current;
          if (snapshot?.encounterId === eid) {
            for (const { combatant, combatantId, damage } of results) {
              const before = previous.combatants.find((candidate) => candidate.id === combatant.id);
              const observed = snapshot.combatants.get(combatant.id);
              const staleObserved = feedbackOperation.stale.get(combatant.id);
              if (feedbackOperation.emitted.has(combatant.id)) continue;
              if (staleObserved && !sameHpFeedbackSnapshot(staleObserved, combatant)) continue;
              // A refetch may have already observed a different change to this target.
              // Do not fold that remote update into this local result (or label it crit).
              if (
                !before
                || !observed
                || (!sameHpFeedbackSnapshot(observed, before) && !sameHpFeedbackSnapshot(observed, combatant))
              ) continue;
              appendHpFeedbackEvents(diffHpFeedback(
                hpFeedbackSnapshot([before]),
                [combatant],
                damage.isCrit ? new Set([combatantId]) : new Set(),
              ));
              snapshot.combatants.set(combatant.id, combatant);
              feedbackOperation.emitted.add(combatant.id);
            }
          }
        }
        bulkHpFeedbackOperationsRef.current.delete(bulkOperationId);
        await invalidateEncounter(queryClient, eid);
      } catch (err) {
        bulkHpFeedbackOperationsRef.current.delete(bulkOperationId);
        const rollbackBaseline = previous;
        if (rollbackBaseline) {
          const restored = queryClient.setQueryData<EncounterWithCombatants>(
            queryKeys.encounter(eid),
            (current) => current
              ? rollbackOptimisticHpTargets(current, rollbackBaseline, targets)
              : rollbackBaseline,
          );
          seedHpFeedbackSnapshot(restored);
        }
        void invalidateEncounter(queryClient, eid);
        // Same rule as the single-target stepper: an unknown outcome is not a failure.
        if (isAmbiguousOutcome(err)) enterReconciling();
        else reportError(err);
        throw err;
      } finally {
        bulkHpApplyPendingRef.current = false;
        if (queryClient.isMutating({ mutationKey: HP_MUTATION_KEY }) === 0) hitOutsideQueueRef.current = false;
        setBulkHpApplyPending(false);
      }
    },
    [eid, HP_MUTATION_KEY, queryClient, reportError, ruleSystem, enterReconciling, isDm, seedHpFeedbackSnapshot, appendHpFeedbackEvents, setActionError, turnAdvancePendingRef],
  );

  return { HP_MUTATION_KEY, hpDelta, hpMutationCount, applyHpDeltaBulk, bulkHpApplyPending, bulkHpApplyPendingRef, hpFeedbackByCombatant };
}
