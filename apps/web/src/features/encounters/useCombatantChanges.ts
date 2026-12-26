import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Combatant, EncounterWithCombatants } from '@campfire/schema';
import { isAmbiguousOutcome } from '../../lib/ambiguousMutation';
import { api, API } from '../../lib/api';
import { invalidateEncounter, queryKeys } from '../../lib/query';
import { combatantPatchUrl } from './combat/combatantPatchUrl';
import { duplicateCombatantName } from './duplicateCombatantName';
import type { ActionErrorState } from './encounterActionError';
import { hpPatchWithActor, HP_LOG_PATCH_KEYS } from './hpLogActor';

/**
 * Changes to one combatant, and which combatants wait for an answer: only their rows are held.
 * Hit points that go up or down have their own queue, see `useHitPointQueue`.
 */
export function useCombatantChanges({
  eid, encounter, isDm, riskyBlocked, reconcileBlocks, setActionError, reportError, enterReconciling,
}: {
  eid: number;
  encounter: EncounterWithCombatants | null;
  isDm: boolean;
  /** True while the page is not live. */
  riskyBlocked: boolean;
  /** True while the page looks up what became of a lost answer. */
  reconcileBlocks: boolean;
  setActionError: (error: ActionErrorState) => void;
  reportError: (error: unknown) => void;
  /** For a lost answer: holds the controls until the page has read what was saved. */
  enterReconciling: () => void;
}) {
  const queryClient = useQueryClient();
  // Per-combatant in-flight tracking (issue #73) — replaces the single global `busy`
  // flag so one combatant's slower edit (rename, condition, initiative…) disables only
  // that row, never the whole tracker. HP steppers bypass this entirely: they're
  // optimistic and stay live even while a request is in flight.
  const [pendingCombatantIds, setPendingCombatantIds] = useState<ReadonlySet<number>>(() => new Set());
  // React state disables the source row after render; the ref closes the same-tick
  // double-click window before that render can happen.
  const pendingDuplicateCombatantIds = useRef(new Set<number>());
  const markCombatantPending = useCallback((combatantId: number, on: boolean) => {
    setPendingCombatantIds((prev) => {
      const next = new Set(prev);
      if (on) next.add(combatantId);
      else next.delete(combatantId);
      return next;
    });
  }, []);
  useEffect(() => {
    setPendingCombatantIds(new Set());
  }, [eid]);

  // General per-combatant patch (conditions, death saves, initiative, rename, max/temp HP,
  // token position). Non-optimistic but per-combatant: onMutate flags just this row as
  // pending, onSettled clears it and reconciles. Concurrent edits to different combatants
  // don't block each other.
  const combatantPatch = useMutation({
    // Issue #1992 (round 7): the URL is built from `encounterId` — a per-call variable
    // supplied by the caller — never from the outer `eid` closure. See
    // `combatantPatchUrl`'s own doc comment for why that distinction is the entire fix.
    mutationFn: ({ combatantId, encounterId, patch }: { combatantId: number; encounterId: number; patch: Record<string, unknown> }) =>
      api.patch<Combatant>(combatantPatchUrl(API, encounterId, combatantId), patch),
    onMutate: ({ combatantId }) => {
      setActionError(null);
      markCombatantPending(combatantId, true);
    },
    onError: reportError,
    onSettled: (_data, _err, { combatantId }) => {
      markCombatantPending(combatantId, false);
      invalidateEncounter(queryClient, eid);
    },
  });

  const duplicateCombatant = useMutation({
    mutationFn: ({ body }: { combatantId: number; body: Record<string, unknown> }) =>
      api.post<Combatant>(`${API}/encounters/${eid}/combatants`, body),
    onMutate: () => setActionError(null),
    onError: (err) => {
      if (isAmbiguousOutcome(err)) enterReconciling();
      else reportError(err);
    },
    onSettled: (_data, _err, { combatantId }) => {
      pendingDuplicateCombatantIds.current.delete(combatantId);
      markCombatantPending(combatantId, false);
      invalidateEncounter(queryClient, eid);
    },
  });

  const requestDuplicateCombatant = useCallback(
    (combatant: Combatant, rosterNames: readonly string[]) => {
      if (riskyBlocked || reconcileBlocks || pendingDuplicateCombatantIds.current.has(combatant.id)) return;
      pendingDuplicateCombatantIds.current.add(combatant.id);
      markCombatantPending(combatant.id, true);
      duplicateCombatant.mutate({
        combatantId: combatant.id,
        body: {
          kind: combatant.kind,
          duplicateOfCombatantId: combatant.id,
          name: duplicateCombatantName(combatant.name, rosterNames),
          ruleEntryId: combatant.ruleEntryId ?? undefined,
          statblock: combatant.statblock ?? undefined,
          hpMax: typeof combatant.hpMax === 'number' && combatant.hpMax > 0 ? combatant.hpMax : undefined,
          initMod: combatant.initMod,
          initiativeGroup: combatant.initiativeGroup ?? undefined,
          tokenSize: combatant.tokenSize,
        },
      });
    },
    [duplicateCombatant, markCombatantPending, reconcileBlocks, riskyBlocked],
  );

  const combatantTurnState = useMutation({
    mutationFn: ({ combatantId, patch }: { combatantId: number; patch: Record<string, unknown> }) =>
      api.post(`${API}/encounters/${eid}/combatants/${combatantId}/turn-state`, patch),
    onMutate: () => setActionError(null),
    onError: reportError,
    onSettled: () => {
      invalidateEncounter(queryClient, eid);
      void queryClient.invalidateQueries({ queryKey: queryKeys.encounterTurn(eid) });
    },
  });

  // Issue #1909 scope note: earlier rounds of this PR added a CAS token + debounce/
  // serialization queue to this whole-statblock PATCH (the in-app statblock editor's
  // onChange path), trying to close a pre-existing lost-update on a caller this issue
  // never named. That mechanism went through five review-caught regressions in a row (no
  // token → lost updates; token added → 409 on every keystroke; token re-read at send time
  // → guard defeated by a concurrent writer; token latched per-combatant → permanent
  // lockout after any other encounter write; draft leaked across an encounter-id change
  // mid-debounce) — a strong signal it was being built in the wrong place for this PR.
  // Reverted back to this endpoint's actual, and already-solved, scope: `patchCombatant`
  // sends every patch (including `statblock`) as a plain, immediate, token-less PATCH,
  // exactly as it did before this PR touched this file. This restores the PRE-EXISTING
  // whole-statblock-editor concurrency gap (a concurrent whole-statblock save can still
  // revert another writer's unrelated edit) rather than introducing a new one — that gap
  // predates this PR and is now tracked as its own follow-up issue rather than solved here.
  // What #1909 actually asked for — flipping ONE resource pip no longer clobbers the WHOLE
  // statblock — is unaffected: the pip path went through `adjustCombatantResource`'s
  // delta-based endpoint from the very first round and never depended on this mechanism.
  const patchCombatant = useCallback(
    // Issue #1992 review: returns whether the write actually landed (never rejects — both
    // outcomes RESOLVE) so a caller that needs to know (the statblock editor's save-on-blur,
    // which must not clear its local draft on a rejected write) can await it, while every
    // OTHER call site keeps ignoring the return value exactly as before. combatantPatch's own
    // onError still fires unconditionally (the generic error toast), so nothing here changes
    // what the user is told — only whether CombatantRow discards its draft afterward.
    //
    // Round 5: no longer resolves an `updatedAt` — the statblock draft (the only consumer
    // of that value) moved off a revision-token guard entirely in favor of a content
    // compare (`expectedStatblock`, see combatantStatblockDraft.ts), so there is nothing
    // left that needs this write's row-level token.
    //
    // Round 7 (Devin): `encounterId` is now a required, explicit parameter — every call
    // site passes it (usually the page's own `eid`, but `CombatantRow`'s statblock
    // save-on-blur passes ITS OWN `encounterId` prop instead) rather than this function
    // resolving it from the surrounding closure. See `combatantPatchUrl`'s doc comment for
    // why that distinction is what actually fixes the wrong-encounter-on-navigation defect.
    (encounterId: number, combatantId: number, patch: Record<string, unknown>) => {
      const needsActor = Object.keys(patch).some((key) => HP_LOG_PATCH_KEYS.has(key));
      const actorCombatantId =
        needsActor && encounter?.status === 'running' ? (encounter.currentCombatantId ?? undefined) : undefined;
      const enriched = needsActor ? hpPatchWithActor(patch, actorCombatantId, combatantId, isDm) : patch;
      return combatantPatch.mutateAsync({ combatantId, encounterId, patch: enriched }).then(
        () => ({ ok: true }),
        () => ({ ok: false }),
      );
    },
    [combatantPatch, encounter?.status, encounter?.currentCombatantId, isDm],
  );

  const patchCombatantTurnState = useCallback(
    (combatantId: number, patch: Record<string, unknown>) => combatantTurnState.mutate({ combatantId, patch }),
    [combatantTurnState],
  );

  return { pendingCombatantIds, markCombatantPending, patchCombatant, requestDuplicateCombatant, combatantTurnState, patchCombatantTurnState };
}
