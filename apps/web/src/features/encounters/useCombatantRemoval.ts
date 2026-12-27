import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { CombatantRemoveResult, EncounterWithCombatants } from '@campfire/schema';
import { api, API, isAmbiguousMutation, isTransientError } from '../../lib/api';
import { newOperationId } from '../../lib/keyedMutation';
import { invalidateEncounter } from '../../lib/query';
import { isCurrentCombatantUndoEncounter } from './combatantLifecycle';
import type { ActionErrorState } from './encounterActionError';

/**
 * Takes a combatant out of a fight, and puts them back. The fight page itself must call this: it
 * stays mounted while another fight loads, and the key of a removal whose answer was lost is
 * not forgotten.
 */
export function useCombatantRemoval({
  eid, encounter, activeEncounterIdRef, trashedEncounterIdsRef, markCombatantPending, dismissOtherUndos, setActionError, reportError,
}: {
  eid: number;
  encounter: EncounterWithCombatants | null;
  /** The fight on screen now, for an answer that comes after the DM went to another. */
  activeEncounterIdRef: MutableRefObject<number>;
  trashedEncounterIdsRef: MutableRefObject<Set<number>>;
  markCombatantPending: (combatantId: number, on: boolean) => void;
  /** Only the newest undo stays. */
  dismissOtherUndos: () => void;
  setActionError: (error: ActionErrorState) => void;
  reportError: (error: unknown) => void;
}) {
  const queryClient = useQueryClient();
  // Keep one key for a remove intent until a definite response. If its success
  // response is lost, pressing Remove again must replay the same receipt rather
  // than turn the retry into a 404 after the original delete committed.
  const combatantRemovalKeys = useRef(new Map<string, string>());
  const [pendingCombatantUndo, setPendingCombatantUndo] = useState<{ name: string | undefined; undoToken: string; encounterId: number } | null>(null);
  const [confirmRemoveCombatantId, setConfirmRemoveCombatantId] = useState<number | null>(null);
  // Both belong to the fight they were opened in: a question answered in the next one would go to that one.
  useEffect(() => {
    setPendingCombatantUndo(null);
    setConfirmRemoveCombatantId(null);
  }, [eid]);

  const removeCombatant = (combatantId: number) => {
    const snapshot = encounter?.combatants.find((combatant) => combatant.id === combatantId);
    const requestEncounterId = eid;
    const removalKey = `${requestEncounterId}:${combatantId}`;
    const idempotencyKey = combatantRemovalKeys.current.get(removalKey) ?? newOperationId();
    combatantRemovalKeys.current.set(removalKey, idempotencyKey);
    setActionError(null);
    markCombatantPending(combatantId, true);
    api
      .delete<CombatantRemoveResult>(`${API}/encounters/${requestEncounterId}/combatants/${combatantId}`, { json: { idempotencyKey } })
      .then(({ undoToken }) => {
        combatantRemovalKeys.current.delete(removalKey);
        if (
          !isCurrentCombatantUndoEncounter(requestEncounterId, activeEncounterIdRef.current) ||
          trashedEncounterIdsRef.current.has(requestEncounterId)
        ) return;
        setConfirmRemoveCombatantId(null);
        dismissOtherUndos();
        setPendingCombatantUndo({ name: snapshot?.name, undoToken, encounterId: requestEncounterId });
        invalidateEncounter(queryClient, requestEncounterId);
      })
      .catch((error) => {
        // A response from the application conclusively rejected the intent. Keep
        // the key for transient failures (including retryable HTTP 408/425/429) and
        // ambiguous mutation timeouts, so Retry remains a safe replay even when the
        // server committed first.
        if (!isTransientError(error) && !isAmbiguousMutation(error)) combatantRemovalKeys.current.delete(removalKey);
        if (isCurrentCombatantUndoEncounter(requestEncounterId, activeEncounterIdRef.current)) reportError(error);
      })
      .finally(() => {
        if (isCurrentCombatantUndoEncounter(requestEncounterId, activeEncounterIdRef.current)) markCombatantPending(combatantId, false);
      });
  };

  async function undoRemoveCombatant() {
    if (!pendingCombatantUndo) return;
    if (pendingCombatantUndo.encounterId !== eid) {
      setPendingCombatantUndo(null);
      return;
    }
    const requestEncounterId = pendingCombatantUndo.encounterId;
    const undoToken = pendingCombatantUndo.undoToken;
    try {
      await api.post(`${API}/encounters/${requestEncounterId}/combatants/undo-remove`, { undoToken });
      setPendingCombatantUndo((pending) => pending?.undoToken === undoToken ? null : pending);
      await invalidateEncounter(queryClient, requestEncounterId);
    } catch (err) {
      if (isCurrentCombatantUndoEncounter(requestEncounterId, activeEncounterIdRef.current)) reportError(err);
      throw err;
    }
  }

  return { confirmRemoveCombatantId, setConfirmRemoveCombatantId, removeCombatant, pendingCombatantUndo, setPendingCombatantUndo, undoRemoveCombatant };
}
