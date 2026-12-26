import { useTranslation } from 'react-i18next';
import { Btn } from '../../components/ui';
import type { ReconcileState } from '../../lib/ambiguousMutation';
import { confirmEncounterOverride, type EncounterOverrideAuthority, type EncounterOverrideState, type EncounterSyncState } from './encounterSyncState';

// Issue #2160 (Viewer-explicit-gating, staged ahead of the full role-based combatant
// drawer): a Viewer's read-only status in the runner was previously emergent — every
// write control simply never mounts (`canEditCombatantPermission` reduces to false for
// `isViewer`, see the comment above that function), so there was no single place that
// told a Viewer WHY the tracker looked inert. `isViewer` is the same flag
// `deriveCampaignAccess` already derives from role; this only makes its consequence
// visible instead of leaving it to be inferred from a page of absent buttons.
export function ViewerReadOnlyBanner() {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="viewer-read-only-banner"
      className="rounded-lg border border-slate-700 bg-slate-900/40 px-3 py-2 text-sm"
    >
      {t('encounters.viewer.readOnlyBanner')}
    </div>
  );
}

// Issue #580 — ambiguous outcome. NOT an error banner: the write may well have
// succeeded, and calling it a failure is what pushes a DM into re-clicking (a new
// intent, new key, real double damage). While `checking`, the HP steppers and turn
// controls below are disabled; the message flips to a short acknowledgement once
// committed state has actually been re-read.
export function MutationReconcileBanner({ phase }: { phase: ReconcileState['phase'] }) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="mutation-reconcile-banner"
      data-phase={phase}
      className="rounded-lg border border-[var(--color-warning)]/40 bg-[var(--color-warning)]/10 px-3 py-2 text-sm"
    >
      {phase === 'checking'
        ? t('encounters.reconcile.checking')
        : t('encounters.reconcile.done')}
    </div>
  );
}

/** Offers to go on with old data while the live connection is down, and says so once somebody did. */
export function SyncOverridePrompts({ offered, ownOffered, authority, override, encounterSync, onGrant }: {
  offered: boolean;
  ownOffered: boolean;
  authority: EncounterOverrideAuthority;
  override: EncounterOverrideState;
  encounterSync: EncounterSyncState;
  onGrant: (override: EncounterOverrideState) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {/* Issue #1446: while not live, conflict-prone actions are blocked but confirmable —
          a stuck stream (proxy buffering, a terminated long-lived connection, …) must not
          brick combat permanently. Granting the override does not touch the banner above,
          which stays visible for as long as the stream is unhealthy so the DM never loses
          track of which mode they're in. DM-only (canDmWrite): this is the table-wide
          override — unblocks every conflict-prone control. Issue #1914 adds a second,
          player-facing prompt just below, scoped to the confirming player's own combatant
          only; a player has no path to grant THIS one. */}
      {offered && (
        <div
          role="status"
          aria-live="polite"
          data-testid="encounter-sync-override-prompt"
          className="rounded-lg border border-[var(--color-warning)]/40 bg-[var(--color-warning)]/10 px-3 py-2 text-sm flex items-center gap-2 flex-wrap"
        >
          <span>{t('encounters.sync.overridePrompt')}</span>
          <Btn
            density="xs"
            ghost
            className="text-xs"
            data-testid="encounter-sync-override-confirm"
            onClick={() => {
              // Defense in depth alongside the gate above — never let a non-DM or a
              // stale-identity viewer grant the override even if this handler is somehow
              // reachable; the tag is set from THIS context, satisfying the campaign/
              // identity preconditions by construction.
              if (!authority.canDmWrite || authority.staleIdentity) return;
              onGrant(confirmEncounterOverride(authority.campaignId, authority.userId));
            }}
          >
            {t('encounters.sync.overrideConfirm')}
          </Btn>
        </div>
      )}
      {/* Issue #1914: the scoped, player-facing "continue anyway" — visible only to a
          non-DM viewer with at least one owned combatant in THIS encounter (an offer with
          nothing to unblock would be a dead prompt). Grants `scope: 'own-combatant'`
          explicitly; `gateForWrite` is what actually confines its effect to the confirming
          player's own combatant rows, not this handler. */}
      {ownOffered && (
        <div
          role="status"
          aria-live="polite"
          data-testid="encounter-sync-own-override-prompt"
          className="rounded-lg border border-[var(--color-warning)]/40 bg-[var(--color-warning)]/10 px-3 py-2 text-sm flex items-center gap-2 flex-wrap"
        >
          <span>{t('encounters.sync.ownOverridePrompt')}</span>
          <Btn
            density="xs"
            ghost
            className="text-xs"
            data-testid="encounter-sync-own-override-confirm"
            onClick={() => {
              // Defense in depth alongside the gate above — never let a DM/staff-only or a
              // stale-identity viewer grant the scoped override even if this handler is
              // somehow reachable, and never grant it with `scope: 'dm'`.
              if (!authority.canPlayerWrite || authority.canDmWrite || authority.staleIdentity) return;
              onGrant(
                confirmEncounterOverride(authority.campaignId, authority.userId, 'own-combatant'),
              );
            }}
          >
            {t('encounters.sync.ownOverrideConfirm')}
          </Btn>
        </div>
      )}
      {override.active && encounterSync !== 'live' && (
        <span className="tag tag-accent" data-testid="encounter-sync-override-active" style={{ fontSize: 11 }}>
          {override.scope === 'own-combatant'
            ? t('encounters.sync.ownOverrideActive')
            : t('encounters.sync.overrideActive')}
        </span>
      )}
    </>
  );
}
