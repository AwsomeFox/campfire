import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { EncounterWithCombatants } from '@campfire/schema';
import { LAIR_INITIATIVE_COUNT } from '@campfire/schema';
import { DetailPageWayfinding } from '../../components/DetailPageWayfinding';
import { PrintOnly } from '../../components/PrintOnly';
import { Btn } from '../../components/ui';
import { DEATH_STATE_LABEL } from './combat/DeathSaves';
import { TurnTimerControl } from './DmLifecycleHeader';
import { TurnElapsedChip } from './TurnElapsedChip';

const STATUS_LABEL: Record<string, string> = {
  preparing: 'Preparing',
  running: 'Running',
  ended: 'Ended',
};

const STATUS_TAG_CLASS: Record<string, string> = {
  preparing: 'tag tag-neutral',
  running: 'tag tag-accent',
  ended: 'tag tag-outline',
};

/** The way out of the fight: back to the list, or to the AI table when an AI runs the game. */
export function EncounterBackLinks({ campaignId, encounterId, aiRunsGame }: {
  campaignId: number;
  encounterId: number;
  aiRunsGame: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="cf-vtt-back">
      <DetailPageWayfinding
        campaignId={campaignId}
        defaultPath={`/c/${campaignId}/encounters`}
        defaultLabel="← Back to encounters"
      />
      {/* Beside Back because that corner of the header stays on screen at every width. The
          table page uses the state to offer the way back to this fight. */}
      {aiRunsGame && (
        <Link
          to={`/c/${campaignId}/table`}
          state={{ fromEncounterId: encounterId }}
          className="btn btn-ghost text-xs cf-density-xs"
          data-testid="encounter-ai-table-link"
        >
          {t('nav.aiTable')}
        </Link>
      )}
    </div>
  );
}

/** The fight's status, or a warning that players cannot see the running fight. */
export function EncounterStatusTag({ status, runningHidden, canEdit, onShowToPlayers }: {
  status: EncounterWithCombatants['status'];
  runningHidden: boolean;
  canEdit: boolean;
  onShowToPlayers: () => void;
}) {
  const { t } = useTranslation();
  return runningHidden ? (
    <>
      <span className="tag tag-amber" data-testid="encounter-running-hidden">
        {t('encounters.run.runningHidden')}
      </span>
      {canEdit && (
        <Btn density="xs" onClick={onShowToPlayers}>
          {t('encounters.run.showToPlayers')}
        </Btn>
      )}
    </>
  ) : (
    <span className={STATUS_TAG_CLASS[status]}>
      {STATUS_LABEL[status]}
    </span>
  );
}

// The template's header pill. The round text stays one contiguous string —
// splitting it into a kicker + numeral would read the same but break every
// caller that looks for "Round 3".
export function EncounterRoundMeta({ encounter, isDm, timerControlShown, timerControlDisabled, onSetTurnTimerSeconds }: {
  encounter: EncounterWithCombatants;
  isDm: boolean;
  timerControlShown: boolean;
  timerControlDisabled: boolean;
  onSetTurnTimerSeconds: (seconds: number) => void;
}) {
  return (
    <div className="cf-vtt-meta">
      {encounter.status === 'running' && (
        <span className="tag tag-neutral">
          Round {encounter.round}
          {encounter.turnPhase === 'lair' ? ` · Lair (init ${LAIR_INITIATIVE_COUNT})` : ''}
        </span>
      )}
      {/* Turn timer (issue #1935): DM-cockpit elapsed chip next to the round tag. Players
          get the same information (only once a limit is set) via PlayerVitalsHeader below,
          not here — see TurnElapsedChip's audience doc. */}
      {isDm && (
        <TurnElapsedChip
          turnStartedAt={encounter.turnStartedAt}
          turnTimerSeconds={encounter.turnTimerSeconds}
          audience="dm"
        />
      )}
      {/* The pacing-limit setting, beside the readout it drives. It used to open from
          an unlabeled stopwatch at the head of the lifecycle control group, a row
          below this pill — the control and its effect were nowhere near each other. */}
      {isDm && timerControlShown && (
        <TurnTimerControl
          turnTimerSeconds={encounter.turnTimerSeconds}
          onSetTurnTimerSeconds={onSetTurnTimerSeconds}
          disabled={timerControlDisabled}
        />
      )}
    </div>
  );
}

/** The fight on paper: status, round and roster. */
export function EncounterPrintSheet({ encounter }: { encounter: EncounterWithCombatants }) {
  return (
    <PrintOnly>
      <section className="cf-print-only cf-print-paper" aria-label="Encounter reference sheet">
        <h1>{encounter.name}</h1>
        <p><strong>Status:</strong> {STATUS_LABEL[encounter.status]} · <strong>Round:</strong> {encounter.round}</p>
        <table className="cf-print-roster">
          <thead><tr><th>Initiative / order</th><th>Combatant</th><th>Type</th><th>AC</th><th>Current / max / temp HP</th><th>Conditions / status</th><th>Notes / tracking</th></tr></thead>
          <tbody>{encounter.combatants.map((combatant, index) => (
            <tr key={combatant.id}>
              <td>{combatant.initiative ?? '—'} / {index + 1}</td>
              <td>{combatant.name}</td>
              <td>{combatant.kind}</td>
              <td>{combatant.eac != null || combatant.kac != null
                ? [combatant.eac != null ? `EAC ${combatant.eac}` : null, combatant.kac != null ? `KAC ${combatant.kac}` : null].filter(Boolean).join(' / ')
                : combatant.statblock?.ac ?? '—'}</td>
              <td>{combatant.hpCurrent == null || combatant.hpMax == null ? '—' : `${combatant.hpCurrent} / ${combatant.hpMax} / ${combatant.hpTemp ?? 0}`}</td>
              <td>{[
                ...combatant.conditions,
                combatant.deathState !== 'none'
                  ? (DEATH_STATE_LABEL[combatant.deathState] ?? combatant.deathState)
                  : '',
              ].filter(Boolean).join(', ') || '—'}</td>
              <td aria-label={`Notes for ${combatant.name}`} />
            </tr>
          ))}</tbody>
        </table>
      </section>
    </PrintOnly>
  );
}
