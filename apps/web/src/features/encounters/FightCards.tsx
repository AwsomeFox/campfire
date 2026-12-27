import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Combatant, EncounterWithCombatants } from '@campfire/schema';
import { LAIR_INITIATIVE_COUNT } from '@campfire/schema';
import { GatedControl } from '../../components/GatedControl';
import { Btn, Card, TextInput } from '../../components/ui';
import { filterPlayerSafeCombatants } from '../screen/playerSafe';
import { endedSummaryTallies } from './encounterEndedSummary';
import { gateReasonText, nextTurnGateReason } from './lifecycleGate';

/** Asks for the saving throw that decides whether a damaged combatant keeps concentrating. */
export function ConcentrationCheckCard({ combatantName, check, canResolve, busy, onResolve }: {
  combatantName: string;
  check: Combatant['turnState']['pendingConcentrationChecks'][number];
  canResolve: boolean;
  busy: boolean;
  onResolve: (outcome: 'pass' | 'fail') => void;
}) {
  const { t } = useTranslation();
  return (
    <Card density="compact" className="border border-warning" role="alert" aria-live="assertive" style={{ padding: 12 }} data-testid="concentration-check-prompt">
      <strong>{t('fight.cards.concentrationSave', { name: combatantName })}</strong>
      <p className="text-muted" style={{ margin: '4px 0 10px' }}>
        {t('fight.cards.concentrationCheck', { dc: check.dc, damage: check.damage })}
      </p>
      {canResolve ? (
        <div className="flex gap-2">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => onResolve('pass')}
          >
            {t('fight.cards.concentrationPassed')}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => onResolve('fail')}
          >
            {t('fight.cards.concentrationFailed')}
          </button>
        </div>
      ) : (
        <p className="text-muted" style={{ margin: 0 }}>
          {t('fight.cards.concentrationWaiting')}
        </p>
      )}
    </Card>
  );
}

/** Shown while the lair acts, between two combatants. */
export function LairActionCard({ canDmWrite, safetyHoldActive, riskyBlocked, headerBusy, onNextTurn }: {
  canDmWrite: boolean;
  safetyHoldActive: boolean;
  riskyBlocked: boolean;
  headerBusy: boolean;
  onNextTurn: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Card
      density="compact" elev="sm"
      data-testid="lair-action-slot"
      style={{
        padding: '12px 14px',
        borderInlineStart: '2px solid var(--color-accent)',
        background: 'color-mix(in srgb, var(--color-accent) 10%, transparent)',
      }}
    >
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-sm font-semibold text-white">{t('fight.cards.lairAction')}</span>
        <span className="tag tag-accent">{t('fight.cards.lairInitiative', { count: LAIR_INITIATIVE_COUNT })}</span>
        <span className="text-sm text-muted">{t('fight.cards.lairHint')}</span>
        {canDmWrite && (
          // Issue #1933 review: this is the THIRD entry point to `nextTurn`, alongside
          // the keyboard shortcut and DmLifecycleHeader's button. Both of those got the
          // safety-hold mirror; this one did not, so a DM resolving a lair action while
          // the table is paused fired a write `assertNoSafetyHold` rejects and got a
          // bare error — the exact "server rejects and the UI cannot say why" outcome
          // this issue exists to remove. Same shared resolver as the header, so all
          // three agree by construction rather than by three people remembering.
          // `ml-auto` moves to the WRAPPER: it is the flex item of this row now, so the
          // button's own auto margin would push nothing (issue #1933 review).
          <GatedControl
            className="ms-auto"
            reason={gateReasonText(nextTurnGateReason({ safetyHoldActive, riskyBlocked }), t, headerBusy)}
          >
            <Btn disabled={headerBusy || riskyBlocked} onClick={onNextTurn}>
              {t('fight.cards.lairDone')}
            </Btn>
          </GatedControl>
        )}
      </div>
    </Card>
  );
}

/** What the fight cost, on top of the roster once it is over. */
export function EncounterEndedSummary({ encounter, isDm }: { encounter: EncounterWithCombatants; isDm: boolean }) {
  const { t } = useTranslation();
  const visibleCombatants = isDm
    ? encounter.combatants
    : filterPlayerSafeCombatants(encounter.combatants);
  const { dead, downed, survivors } = endedSummaryTallies(visibleCombatants);
  return (
    <Card
      density="comfortable"
      className="space-y-2"
      role="region"
      aria-labelledby="encounter-ended-summary-heading"
      data-testid="encounter-ended-summary"
    >
      <h2 id="encounter-ended-summary-heading" className="text-sm font-bold text-white m-0">
        {t('fight.cards.summary.heading')}
      </h2>
      <div className="flex gap-4 flex-wrap text-[13px]" data-testid="encounter-ended-summary-tallies">
        <span>
          {t('fight.cards.summary.rounds')} <b>{encounter.round}</b>
        </span>
        <span>
          {t('fight.cards.summary.dead')} <b>{dead.length}</b>
          {dead.length > 0 && (
            <span className="text-muted"> ({dead.map((c) => c.name).join(', ')})</span>
          )}
        </span>
        <span>
          {t('fight.cards.summary.downed')} <b>{downed.length}</b>
          {downed.length > 0 && (
            <span className="text-muted"> ({downed.map((c) => c.name).join(', ')})</span>
          )}
        </span>
        <span>
          {t('fight.cards.summary.survivors')} <b>{survivors.length}</b>
          {survivors.length > 0 && (
            <span className="text-muted"> ({survivors.map((c) => c.name).join(', ')})</span>
          )}
        </span>
      </div>
    </Card>
  );
}

/**
 * The 13th Age escalation die. Keep this mounted and use `shown` to hide it: a number typed into
 * the override field must survive the card going away and coming back.
 */
export function EscalationDieCard({ shown, encounter, canDmWrite, disabled, onChange, onError }: {
  shown: boolean;
  encounter: EncounterWithCombatants;
  canDmWrite: boolean;
  disabled: boolean;
  onChange: (change: { held?: boolean; override?: number | null }) => void;
  onError: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [escalationOverrideDraft, setEscalationOverrideDraft] = useState('');
  useEffect(() => {
    setEscalationOverrideDraft(encounter.escalationDieOverride == null ? '' : String(encounter.escalationDieOverride));
  }, [encounter.id, encounter.escalationDieOverride]);
  const toggleEscalationHold = (held: boolean) => onChange({ held });
  const clearEscalationOverride = () => onChange({ override: null });
  const applyEscalationOverride = () => {
    const value = Number(escalationOverrideDraft);
    if (!Number.isInteger(value) || value < 0 || value > 6) {
      onError(t('fight.cards.escalation.invalid'));
      return;
    }
    onChange({ override: value });
  };

  if (!shown) return null;
  return (
    <Card
      density="compact" elev="sm"
      data-testid="archmage-escalation-panel"
      style={{
        padding: '12px 14px',
        borderInlineStart: '2px solid var(--color-accent)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-sm font-semibold text-white">{t('fight.cards.escalation.title')}</span>
        <span className="tag tag-accent" dir="ltr" aria-label={t('fight.cards.escalation.valueLabel', { value: encounter.escalationDie })}>
          +{encounter.escalationDie}
        </span>
        <span className="text-xs text-muted">
          {t('fight.cards.escalation.roundDefault', { round: encounter.round, value: Math.max(0, Math.min(6, encounter.round - 1)) })}
          {encounter.escalationDieHeld ? t('fight.cards.escalation.held') : ''}
          {encounter.escalationDieOverride != null ? t('fight.cards.escalation.overridden', { value: encounter.escalationDieOverride }) : ''}
        </span>
        {canDmWrite && (
          // Issue #1446 re-audit (2nd pass): `updateEscalationDie` has concurrent writers
          // beyond this one tab — the REST controller lets any campaign DM call it, and
          // `set_escalation_die` (mcp-tools.ts) exposes the same unconditional, no-CAS
          // service write over MCP. A stale tab can clobber a newer override/hold set by a
          // co-DM or an MCP caller — genuinely shared state, so these stay gated like the
          // other conflict-prone controls.
          <div className="flex items-center gap-2 flex-wrap ms-auto">
            <Btn density="xs"
              ghost
              className="text-xs"
              disabled={disabled}
              onClick={() => toggleEscalationHold(!encounter.escalationDieHeld)}
            >
              {encounter.escalationDieHeld ? t('fight.cards.escalation.resume') : t('fight.cards.escalation.hold')}
            </Btn>
            <TextInput
              aria-label={t('fight.cards.escalation.overrideLabel')}
              inputMode="numeric"
              value={escalationOverrideDraft}
              onChange={(e) => setEscalationOverrideDraft(e.target.value)}
              placeholder="0–6"
              style={{ width: 72, minHeight: 30, fontSize: 12 }}
            />
            <Btn density="xs"
              ghost
              className="text-xs"
              disabled={disabled || escalationOverrideDraft.trim() === ''}
              onClick={applyEscalationOverride}
            >
              {t('fight.cards.escalation.override')}
            </Btn>
            {encounter.escalationDieOverride != null && (
              <Btn density="xs"
                ghost
                className="text-xs"
                disabled={disabled}
                onClick={clearEscalationOverride}
              >
                {t('fight.cards.escalation.clear')}
              </Btn>
            )}
          </div>
        )}
      </div>
      <details>
        <summary className="text-xs text-muted cursor-pointer">{t('fight.cards.escalation.rulesHeading')}</summary>
        <div className="text-xs text-muted mt-2 space-y-1">
          <p className="m-0">
            {t('fight.cards.escalation.rules')}
          </p>
          {encounter.escalationDieHistory.length > 0 && (
            <ol className="m-0 ps-4">
              {encounter.escalationDieHistory.slice(-5).map((h, i) => (
                <li key={`${h.at}-${i}`}>
                  {t('fight.cards.escalation.historyLine', { round: h.round, value: h.value, note: h.note || h.source })}
                </li>
              ))}
            </ol>
          )}
        </div>
      </details>
    </Card>
  );
}
