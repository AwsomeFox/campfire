import { useRef, useState, type MutableRefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { EncounterWithCombatants } from '@campfire/schema';
import { api, API } from '../../lib/api';
import { queryKeys } from '../../lib/query';
import { reconcileEncounterPatchResponse, type QueuedEncounterPatch } from './encounterPatchQueue';

/**
 * Reads the fight, and counts the reads that came back. The count is for whoever must know that a
 * read is newer than something else: whose turn it is, and the order after a drag.
 */
export function useFightRead({ eid, pendingEncounterPatches }: {
  eid: number;
  /** Changes without an answer yet. They are laid over every read of the fight. */
  pendingEncounterPatches: MutableRefObject<Map<string, QueuedEncounterPatch>>;
}) {
  // Track successful query-function completions separately from TanStack's cache
  // timestamp. Local optimistic `setQueryData` writes advance `dataUpdatedAt`, so that
  // timestamp cannot prove that the reconnect/load catch-up GET actually completed.
  const encounterReadRevisionRef = useRef(0);
  const latestEncounterReadRef = useRef<{
    revision: number;
    encounterId: number;
    encounter: EncounterWithCombatants;
  } | null>(null);
  const [encounterReadRevision, setEncounterReadRevision] = useState(0);
  // Capture the last actual read revision before useQuery can start this encounter's
  // mount refetch. Reading the ref later from a passive effect can observe the completed
  // response instead, leaving the turn-beat resync gate armed until another read.
  const [turnBeatLoadWatermark, setTurnBeatLoadWatermark] = useState(() => ({
    encounterId: eid,
    readRevision: encounterReadRevisionRef.current,
  }));
  if (turnBeatLoadWatermark.encounterId !== eid) {
    setTurnBeatLoadWatermark({
      encounterId: eid,
      readRevision: encounterReadRevisionRef.current,
    });
  }
  const encounterQuery = useQuery({
    queryKey: queryKeys.encounter(eid),
    queryFn: async ({ signal }) => {
      const reconciled = reconcileEncounterPatchResponse(
        await api.get<EncounterWithCombatants>(`${API}/encounters/${eid}`, { signal }),
        pendingEncounterPatches.current.values(),
        '',
        eid,
      );
      // An invalidation can supersede an in-flight poll just before its response
      // publishes. Only the fetch TanStack still accepts may satisfy the one-shot
      // reconnect/load resync gate.
      signal.throwIfAborted();
      const revision = encounterReadRevisionRef.current + 1;
      encounterReadRevisionRef.current = revision;
      latestEncounterReadRef.current = { revision, encounterId: eid, encounter: reconciled };
      setEncounterReadRevision(revision);
      return reconciled;
    },
    enabled: Number.isFinite(eid),
    refetchInterval: 5_000,
  });

  return { encounterQuery, reads: { encounterReadRevision, encounterReadRevisionRef, latestEncounterReadRef, turnBeatLoadWatermark } };
}

export type FightReads = ReturnType<typeof useFightRead>['reads'];
