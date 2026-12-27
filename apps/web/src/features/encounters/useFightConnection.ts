import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../app/auth';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { ApiError, isReadTimeout, isTransientError } from '../../lib/api';
import { formatDateTime, useFormattingLocale, useTimeFormat } from '../../lib/format';
import type { CampaignEventsStatus } from '../../lib/useCampaignEvents';
import {
  CONNECTING_GRACE_MS, deriveEncounterSyncState, ENCOUNTER_OVERRIDE_INACTIVE, encounterActionsBlocked, encounterOverrideAuthorized, encounterOverrideOfferable,
  encounterSyncBannerMessage, encounterSyncOverrideBannerKey, encounterSyncRevisionFromUpdatedAt, gateForWrite, isConnectingGraceElapsed,
  revokeEncounterOverrideIfUnauthorized, settleEncounterOverride, type EncounterOverrideAuthority, type EncounterOverrideState, type EncounterSyncRevision,
} from './encounterSyncState';
import type { useFightRead } from './useFightRead';

/**
 * How sure the page can be that it shows the truth, what is blocked while it cannot, and who chose
 * to go on anyway. The rules themselves are in `encounterSyncState`.
 */
export function useFightConnection({ cid, eid, encounterQuery }: { cid: number; eid: number } & Pick<ReturnType<typeof useFightRead>, 'encounterQuery'>) {
  const { t } = useTranslation();
  const { me, staleIdentity } = useAuth();
  const { canDmWrite, canPlayerWrite } = useCampaignAccess();
  const formattingLocale = useFormattingLocale();
  const timeFormat = useTimeFormat();
  const encounter = encounterQuery.data ?? null;

  const [eventStatus, setEventStatus] = useState<CampaignEventsStatus | null>(null);
  const [encounterReadStale, setEncounterReadStale] = useState(false);
  const [resyncPending, setResyncPending] = useState(false);
  const [syncRevision, setSyncRevision] = useState<EncounterSyncRevision | null>(null);
  // Issue #1446: session-scoped "continue anyway" override for the stale-sync gate, and
  // the first-load `connecting` grace timer that lets a genuine SSE outage (never
  // connects at all) become overridable instead of blocking forever.
  const [encounterSyncOverride, setEncounterSyncOverride] = useState<EncounterOverrideState>(ENCOUNTER_OVERRIDE_INACTIVE);
  const connectingSinceRef = useRef<number | null>(null);
  const [connectingGraceElapsed, setConnectingGraceElapsed] = useState(false);
  // Issue #1446 review fix (round 5) — one level up from the encounter-switch fix below:
  // `eventStatus`, the connecting-grace timer, and `encounterSyncOverride` all belong to
  // the CAMPAIGN's SSE stream (or, for the override, the identity that granted it) — they
  // outlive an encounter switch but NOT a campaign switch or a signed-in-identity change.
  // `RunSessionPage` is reused across BOTH: a cross-campaign SPA navigation (e.g.
  // following a notification link — NotificationsBell.tsx — into a different campaign's
  // encounter) keeps this component mounted with a new `cid`, exactly like an encounter
  // switch keeps it mounted with a new `eid`. Without this, a DM's override confirmed in
  // campaign A would silently authorize stale-state writes in campaign B — a cross-
  // campaign leak of a trust decision, strictly worse than the ergonomic bug it started
  // as. A user-identity change (re-auth as someone else without an intervening route
  // change/remount) is the same class of leak one level further up and is covered by the
  // same key. Rather than another special-cased reset effect (the failure mode behind the
  // last two review rounds — an effect with the wrong dependency array, or a second effect
  // whose reset the first effect's timer didn't expect), this state is explicitly KEYED to
  // `(campaignId, userId)`: the key is compared during render (React's documented
  // "adjust state while rendering" pattern), and a mismatch is corrected in the SAME
  // render that detects it, before any effect below ever observes stream state that
  // belongs to a different campaign or identity. Both behaviors (persist across an
  // encounter switch, reset across a campaign/identity switch) fall out of this one
  // comparison — no per-transition special case to keep re-discovering.
  const campaignStreamKey = `${cid}:${me?.user.id ?? ''}`;
  const [ownedCampaignStreamKey, setOwnedCampaignStreamKey] = useState(campaignStreamKey);
  if (ownedCampaignStreamKey !== campaignStreamKey) {
    setOwnedCampaignStreamKey(campaignStreamKey);
    setEventStatus(null);
    connectingSinceRef.current = null;
    setConnectingGraceElapsed(false);
    setEncounterSyncOverride(ENCOUNTER_OVERRIDE_INACTIVE);
  }

  useEffect(() => {
    if (!encounterQuery.isSuccess || encounterQuery.isFetching || encounterQuery.dataUpdatedAt === 0) return;
    setEncounterReadStale(false);
    setResyncPending(false);
    if (encounter?.updatedAt) {
      setSyncRevision(encounterSyncRevisionFromUpdatedAt(encounter.updatedAt, encounterQuery.dataUpdatedAt));
    }
  }, [encounter?.updatedAt, encounterQuery.dataUpdatedAt, encounterQuery.isFetching, encounterQuery.isSuccess]);

  useEffect(() => {
    if (!encounterQuery.error || encounter == null) return;
    if (encounterQuery.error instanceof ApiError && encounterQuery.error.status >= 400 && encounterQuery.error.status < 500) {
      return;
    }
    if (isTransientError(encounterQuery.error) || isReadTimeout(encounterQuery.error)) {
      setEncounterReadStale(true);
    }
  }, [encounterQuery.error, encounter]);

  // Issue #1446: track how long the CURRENT first-load `connecting` attempt has run so a
  // genuine "SSE never connects" outage degrades to overridable after a bounded grace
  // period rather than blocking forever. The effect body only re-fires when `eventStatus`
  // itself changes, so the `setTimeout` set here still fires later even though nothing
  // else re-renders while the stream stays stuck connecting.
  useEffect(() => {
    const isConnectingLike = eventStatus === null || eventStatus === 'connecting';
    if (!isConnectingLike) {
      connectingSinceRef.current = null;
      setConnectingGraceElapsed(false);
      return;
    }
    if (connectingSinceRef.current == null) connectingSinceRef.current = Date.now();
    if (isConnectingGraceElapsed(connectingSinceRef.current, Date.now())) {
      setConnectingGraceElapsed(true);
      return;
    }
    const remaining = CONNECTING_GRACE_MS - (Date.now() - connectingSinceRef.current);
    const timer = setTimeout(() => setConnectingGraceElapsed(true), remaining);
    return () => clearTimeout(timer);
  }, [eventStatus]);

  const encounterSync = deriveEncounterSyncState({
    eventStatus,
    readStale: encounterReadStale,
    resyncPending,
    staleIdentity,
    connectingGraceElapsed,
  });
  // Issue #1446, final review round: every precondition the "continue anyway" override
  // needs to authorize anything, named once — see `encounterOverrideAuthorized`'s doc for
  // the full enumeration and why each one is there. Five prior review rounds each found a
  // different transition that silently satisfied some of these and bypassed one:
  // canDmWrite alone (a demoted player kept acting), then campaign/identity match (a
  // cross-campaign or cross-identity carry-over), and now staleIdentity — AuthProvider's
  // documented contract for a cached-identity restore is that membership may be obsolete,
  // so the override must be neither offerable nor valid while it is true, however long
  // the outage has lasted or who confirmed it.
  // Issue #1914: `canPlayerWrite` is the scope-specific authority for an 'own-combatant'
  // override, exactly parallel to `canDmWrite` for the 'dm' scope — see
  // `encounterOverrideAuthorized`'s doc for why each scope checks its own authority rather
  // than sharing one.
  const overrideAuthority: EncounterOverrideAuthority = {
    canDmWrite,
    canPlayerWrite,
    staleIdentity,
    campaignId: cid,
    userId: me?.user.id ?? null,
  };
  // A confirmed override is scoped to ONE outage — consumed the moment the stream is live
  // again, so a later, separate outage prompts again rather than silently sailing through
  // on a stale confirmation. ALSO revoked the instant it is no longer authorized (lost the
  // write authority its scope requires, or the identity went stale) — regaining authority
  // requires a fresh confirmation rather than silently resuming the earlier one. Routed
  // through `encounterOverrideAuthorized` itself (issue #1914) rather than a hand-rolled
  // boolean here, so the revoke condition and the render-time authorization check (below)
  // can never drift — the round-4 (#1446) failure mode this guarded against was exactly two
  // different moments computing "authorized" two different ways.
  useEffect(() => {
    setEncounterSyncOverride((prev) => {
      const settled = settleEncounterOverride(prev, encounterSync);
      return revokeEncounterOverrideIfUnauthorized(settled, encounterOverrideAuthorized(settled, overrideAuthority));
    });
  }, [encounterSync, overrideAuthority.canDmWrite, overrideAuthority.canPlayerWrite, overrideAuthority.staleIdentity, overrideAuthority.campaignId, overrideAuthority.userId]);
  // Belt-and-braces alongside the effect above: `encounterOverrideAuthorized` is THE
  // single gate (every precondition, including the campaign/identity tag match),
  // re-evaluated synchronously at render time too — so there is no one-render gap between
  // any precondition changing and the stored flag actually being treated as inactive,
  // where a disqualified viewer's mutations could still slip through.
  const effectiveEncounterSyncOverride: EncounterOverrideState = encounterOverrideAuthorized(
    encounterSyncOverride,
    overrideAuthority,
  )
    ? encounterSyncOverride
    : ENCOUNTER_OVERRIDE_INACTIVE;
  // `riskyBlocked` stays the DM-grade gate exactly as before #1914 (`encounterActionsBlocked`
  // is now itself scope-gated to `'dm'`, so an active 'own-combatant' override never
  // satisfies it) — every existing consumer (next-turn, AoE declare, escalation die, apply
  // damage bar, …) keeps its pre-#1914 behavior unchanged. `gateForWrite` (in
  // `ownStateWriteBlocked` below) is the only place a same-outage 'own-combatant' override can
  // additionally relax anything, and only for the combatant it names by ownership.
  const riskyBlocked = encounterActionsBlocked(encounterSync, effectiveEncounterSyncOverride);
  // Issue #1446 fix: the DM's "continue anyway" acknowledgement re-enables every
  // conflict-prone control at once; a stale-identity viewer confirming it would authorize
  // mutations against a membership snapshot that may no longer be true (final review
  // round). Neither has a path to ever set a 'dm'-scoped `encounterSyncOverride.active`
  // without `canDmWrite`; they stay blocked (with the informational banner) for the
  // duration. This DM offer is distinct from `encounterSyncOwnOverrideOfferable` below
  // (issue #1914) — a player's own-combatant confirm never grants this scope.
  const encounterSyncOverrideOfferable =
    overrideAuthority.canDmWrite
    && !overrideAuthority.staleIdentity
    && encounterOverrideOfferable(encounterSync)
    && !(effectiveEncounterSyncOverride.active && effectiveEncounterSyncOverride.scope === 'dm');
  // Issue #1914: the scoped, player-facing counterpart — offered only to a non-DM viewer
  // with current player-write authority, gated by every other precondition
  // `encounterOverrideAuthorized` will itself require once granted (fresh identity,
  // past the connecting grace, nothing already active). The page adds that the player has a
  // combatant here — an offer with nothing owned to unblock would be a dead prompt.
  const encounterSyncOwnOverrideOfferable =
    overrideAuthority.canPlayerWrite
    && !overrideAuthority.canDmWrite
    && !overrideAuthority.staleIdentity
    && encounterOverrideOfferable(encounterSync)
    && !effectiveEncounterSyncOverride.active;
  // Issue #1446 review fix: once the override is active, controls ARE actionable again —
  // the base banner's "combat actions are paused" copy would be actively false (and
  // contradict the enabled controls for both screen-reader and sighted users). Swap to an
  // override-aware i18n variant that keeps the stale-data warning without that claim.
  // Issue #1914: the variant is itself scope-aware — an 'own-combatant' override must not
  // claim combat at large is unblocked, only the owning player's own combatant.
  const overrideBannerKey = effectiveEncounterSyncOverride.active
    ? encounterSyncOverrideBannerKey(encounterSync, effectiveEncounterSyncOverride.scope)
    : null;
  const encounterSyncBanner = overrideBannerKey ? t(overrideBannerKey) : encounterSyncBannerMessage(t, encounterSync);
  const encounterSyncLastSyncTitle = useMemo(() => {
    if (syncRevision?.lastSyncAt == null) return undefined;
    return t('fight.sync.lastSynced', {
      time: formatDateTime(syncRevision.lastSyncAt, { dateStyle: 'medium', timeStyle: 'short' }),
    });
  }, [syncRevision?.lastSyncAt, formattingLocale, timeFormat, t]);

  // Issue #1446 review fix (round 3) — the encounter-switch lifecycle, considered as a
  // whole rather than one symptom at a time. `RunSessionPage` is reused across encounters
  // within the SAME campaign, so every piece of sync state here has to be deliberately
  // classified as ENCOUNTER-scoped (this encounter's own history — reset on `eid` change)
  // or STREAM/SESSION-scoped (belongs to the campaign SSE connection or the DM's outage
  // acknowledgement, which both outlive any one encounter — must NOT reset here):
  //
  //   ENCOUNTER-scoped (reset below):
  //     - encounterReadStale / resyncPending: this encounter's own REST-read staleness.
  //     - syncRevision: this encounter's own updatedAt/lastSyncAt watermark.
  //
  //   STREAM/SESSION-scoped (deliberately left untouched here):
  //     - eventStatus: tracks the stream that `useFightEvents` listens to, keyed on `cid` — the
  //       SAME connection survives an encounter switch, and the reconnect loop only calls
  //       onStatusChange when the status actually CHANGES, so a still-`connected` stream
  //       never re-announces itself. Nulling this here used to strand the derived sync
  //       state on a stale `connecting` (review round 2 regression).
  //     - connectingSinceRef / connectingGraceElapsed: how long the CURRENT connecting
  //       attempt has run is a stream-level fact, computed entirely inside the
  //       `[eventStatus]`-keyed effect above. Resetting these two HERE, on a dependency
  //       array that does not include `eventStatus`, used to leave that other effect
  //       never re-firing (its own dependency hadn't changed) — so the grace timer could
  //       never be re-armed for the new encounter and it sat on `Connecting` forever with
  //       no override offered (review round 3 regression: the exact permanent block this
  //       issue exists to remove). They now live ENTIRELY in that other effect.
  //     - encounterSyncOverride: a "continue anyway" acknowledgement about the STREAM's
  //       health, not about any one encounter's data — an outage that started while
  //       viewing encounter A is still the same outage after switching to encounter B, so
  //       clearing it here would reintroduce exactly the "confirm on every click" friction
  //       the issue asks to eliminate. Settled only by `settleEncounterOverride` (stream
  //       back to `live`), by losing DM authority, or by a campaign/identity change (see
  //       `campaignStreamKey` above) — never by an encounter switch.
  useEffect(() => {
    setEncounterReadStale(false);
    setResyncPending(false);
    setSyncRevision(null);
  }, [eid]);

  return {
    eventStatus,
    setEventStatus,
    setResyncPending,
    encounterSync,
    encounterSyncBanner,
    encounterSyncLastSyncTitle,
    riskyBlocked,
    /** Whether a change to a combatant's own state must wait. A player may have chosen to go on with their own. */
    ownStateWriteBlocked: (isOwnCombatant: boolean) =>
      gateForWrite('own-combatant', { isOwnCombatant }, encounterSync, effectiveEncounterSyncOverride),
    overridePrompts: {
      offered: encounterSyncOverrideOfferable,
      ownOffered: encounterSyncOwnOverrideOfferable,
      authority: overrideAuthority,
      override: effectiveEncounterSyncOverride,
      encounterSync,
      onGrant: setEncounterSyncOverride,
    },
  };
}
