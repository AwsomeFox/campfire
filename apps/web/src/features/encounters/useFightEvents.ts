import { useCallback, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { useCampaigns } from '../../app/CampaignContext';
import { invalidateCampaignCheckRequests, invalidateEncounter, invalidateEncounterActions, invalidateTableSafety, queryKeys } from '../../lib/query';
import { useCampaignEvents, type CampaignEventsStatus } from '../../lib/useCampaignEvents';
import { shouldInvalidateInlineCharacters } from './inlineCharacterCards';
import type { useCurrentTurn } from './useCurrentTurn';
import type { EncounterPresenceApi } from './useEncounterPresence';
import type { useMapPings } from './useMapPings';

/**
 * Listens to the live events of the campaign for one fight: reads again what an event may have
 * changed, and everything after a gap. It keeps nothing itself.
 */
export function useFightEvents({
  cid, eid, onTurnChanged, expectCatchUpRead, invalidateCampaignCharactersForOwnership, addPing, presenceRef, setResyncPending, setEventStatus,
}: {
  cid: number;
  eid: number;
  addPing: ReturnType<typeof useMapPings>['addPing'];
  /** The other DMs here. A ref, because the page can only say later in the same render who they are. */
  presenceRef: RefObject<Pick<EncounterPresenceApi, 'applySnapshot' | 'redeclare'>>;
  /** After a gap, until the fight was read again. */
  setResyncPending: (pending: boolean) => void;
  setEventStatus: (status: CampaignEventsStatus) => void;
} & Pick<ReturnType<typeof useCurrentTurn>, 'onTurnChanged' | 'expectCatchUpRead' | 'invalidateCampaignCharactersForOwnership'>) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { refresh: refreshCampaigns } = useCampaigns();

  /** Reads everything again that an event in the gap may have changed. */
  const catchUp = useCallback(() => {
    setResyncPending(true);
    // Issue #2092: a dropped connection may have swallowed an `encounter.turn_changed`
    // frame outright — re-arm the REST turn-beat baseline resync (see
    // `useCurrentTurn`) so the catch-up encounter read below
    // re-derives it.
    expectCatchUpRead();
    invalidateEncounter(queryClient, eid);
    invalidateCampaignCharactersForOwnership();
    invalidateCampaignCheckRequests(queryClient, cid);
    // Same staleness the character.updated SSE branch below fixes (issue #1900
    // review): a dropped-then-recovered stream must not leave the Spellbook's
    // /turn-sourced slots/spells stale either.
    void queryClient.invalidateQueries({ queryKey: queryKeys.encounterTurn(eid) });
    // Issue #1933 review: handling the delivered `safety.hold` frame is not enough on
    // its own — a hold activated or released WHILE the stream was down produces no
    // frame to deliver on reconnect. safetyHoldActive now gates Start/Next/Undo/End
    // turn, so without this the controls stay wrongly enabled (or wrongly gated) until
    // useTableSafety's 20s poll happens to land.
    invalidateTableSafety(queryClient, cid);
    void refreshCampaigns();
    // Issue #2212: an outage that crossed the 45s presence TTL let the server reap this
    // DM's entry — re-declare so reconnect restores presence rather than waiting up to a
    // heartbeat. No-op when presence is not enabled.
    presenceRef.current?.redeclare();
  }, [queryClient, eid, cid, setResyncPending, expectCatchUpRead, invalidateCampaignCharactersForOwnership, presenceRef, refreshCampaigns]);

  // Live updates over SSE (issue #4) — players waiting for the DM to hit "Start" (or
  // take a turn, adjust HP, …) see it pushed instantly. Rather than a manual reload, an
  // event just invalidates the encounter's reads and Query refetches. On a remote delete,
  // bounce back to the encounters list rather than surfacing a 404.
  // Issue #421: character.updated (and membership.revoked) have no encounterId — handle
  // them BEFORE the encounterId filter so inline sheet cards refresh on sheet edits.
  useCampaignEvents(Number.isFinite(cid) ? cid : undefined, {
    onEvent: useCallback(
      (event) => {
        // Campaign-owned condition definitions are part of the context snapshot,
        // not the encounter read. A REST or MCP campaign update therefore needs
        // its own thin signal so an open picker receives the new vocabulary.
        if (event.type === 'campaign.updated') {
          void refreshCampaigns();
          return;
        }
        if (event.type === 'party.rest.updated') {
          // This one event represents the whole atomic recovery batch. Linked
          // encounter rows emit their own post-commit encounter.updated frame.
          invalidateCampaignCharactersForOwnership();
          return;
        }
        // Issue #1933 review finding: this event has no encounterId (it is campaign-wide,
        // like character/membership frames above) and was falling into the encounterId
        // filter below, which drops it — so another participant's hold activate/release
        // only reached this page via useTableSafety's own 20s poll. safetyHoldActive
        // gates real writes (start/nextTurn/undoTurn/endTurn), so a stale mirror meant the
        // exact failure this feature exists to prevent: the server rejects and the UI
        // cannot say why, for up to a poll interval. Refetch the safety row immediately
        // instead — the anonymity rules stay enforced there, this frame carries only
        // `active` (see useCampaignEvents' own doc comment on 'safety.hold').
        if (event.type === 'safety.hold') {
          invalidateTableSafety(queryClient, cid);
          return;
        }
        // Sheet / membership frames have no encounterId — must not fall into the
        // encounterId filter below (that was the #421 bug: character events ignored).
        if (shouldInvalidateInlineCharacters(event)) {
          invalidateCampaignCharactersForOwnership();
          // Issue #1901 & #1900 review: an inventory equip/unequip or slot/spell edit emits
          // character.updated — invalidate derived encounter actions AND the turn workspace query.
          invalidateEncounterActions(queryClient, eid);
          if (event.type === 'character.updated' && Number.isFinite(eid)) {
            void queryClient.invalidateQueries({ queryKey: queryKeys.encounterTurn(eid) });
          }
          return;
        }
        // Issue #415: a DM check request landed (or was answered) — refetch the campaign
        // check-request feed so the targeted player's prompt appears / the DM's panel updates.
        if (event.type === 'check.requested' || event.type === 'check.resolved') {
          invalidateCampaignCheckRequests(queryClient, cid);
          return;
        }
        // Issue #2212 (#816 slice 2): a Co-DM joined/left/heartbeat-expired on this
        // encounter. The frame is a FULL snapshot (see EncounterPresenceSnapshot), so the
        // roster is replaced rather than patched — a late or reconnecting client reconciles
        // by swapping its local set. Handle it before the encounter-type filter below (which
        // only admits the encounter.* change signals), and ignore frames for other encounters.
        if (event.type === 'encounter.presence') {
          if (event.encounterId === eid) presenceRef.current?.applySnapshot(event.members);
          return;
        }
        if (event.type !== 'encounter.updated' && event.type !== 'encounter.deleted' && event.type !== 'encounter.ping' && event.type !== 'encounter.turn_changed') return;
        if (event.encounterId !== eid) return;
        if (event.type === 'encounter.deleted') {
          navigate(`/c/${cid}/encounters`);
          return;
        }
        // A ping is a one-shot transient marker — render it, don't refetch the encounter.
        if (event.type === 'encounter.ping') {
          if (event.ping) addPing(event.ping);
          return;
        }
        if (event.type === 'encounter.turn_changed') {
          onTurnChanged(event);
          return;
        }
        invalidateEncounter(queryClient, eid);
        // Issue #1902 rework (round 12, devin; narrowed round 19, codex P2): several
        // in-combat writes mirror HP/conditions or a spell-slot/resource spend onto the
        // linked character SHEET (action-resolver's apply path, `adjustCombatantResource`)
        // while emitting only `encounter.updated` — no `character.updated` frame, so
        // `shouldInvalidateInlineCharacters` above never fires for them. With
        // `campaignCharacters` left stale, `ResourceTrackerPanel`'s cached `char.updatedAt`
        // (the `expectedUpdatedAt` CAS token it sends on a spell-slot spend) goes stale
        // too — a player just healed or damaged mid-combat could get a spurious 409 on
        // their VERY NEXT, otherwise-valid slot spend, for up to the 10s poll interval.
        // Round 12 invalidated on EVERY `encounter.updated` frame to close this, but most
        // frames (an ordinary roll, a token move) mirror no sheet at all — refetching the
        // whole campaign character list on each one is wasted work during a busy fight.
        // The server now tags exactly the frames that mirrored a sheet with
        // `sheetMirrored`, so this only piggybacks the invalidation when it's actually
        // needed.
        if (event.sheetMirrored) invalidateCampaignCharactersForOwnership();
        // Issue #1919 — a death-save roll (like any other combatant write) emits only
        // `encounter.updated`; the persisted combat-log/dice-log event it also wrote would
        // otherwise wait for the events feed's own 5s backstop poll before another viewer's
        // spectator toast (and CombatLog highlight) could appear. Piggybacking this cheap
        // refetch on the SAME frame that already invalidates the encounter itself is enough
        // to satisfy "after the encounter.updated-driven refetch (or within one poll cycle)".
        void queryClient.invalidateQueries({ queryKey: queryKeys.encounterEvents(eid) });
      },
      [eid, cid, navigate, queryClient, addPing, onTurnChanged, invalidateCampaignCharactersForOwnership, presenceRef, refreshCampaigns],
    ),
    // The stream was down for a while, or (while the connection stayed up) parts of it could not be read.
    onReconnect: catchUp,
    onStreamRecovery: catchUp,
    onStatusChange: setEventStatus,
  });
}
