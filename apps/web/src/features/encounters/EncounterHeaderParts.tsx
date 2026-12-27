import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { EncounterWithCombatants } from '@campfire/schema';
import { LAIR_INITIATIVE_COUNT } from '@campfire/schema';
import { DetailPageWayfinding } from '../../components/DetailPageWayfinding';
import { PrintOnly } from '../../components/PrintOnly';
import { Btn } from '../../components/ui';
import { adapterConditionLabel } from '../../lib/adapterVocabularyLabel';
import { DEATH_STATE_LABEL_KEY } from './combat/DeathSaves';
import { TurnElapsedChip } from './TurnElapsedChip';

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
        defaultLabel={t('common.backTo.encounters')}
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
      {t(`encounters.status.${status}`)}
    </span>
  );
}

// The template's header pill. The round text stays one contiguous string —
// splitting it into a kicker + numeral would read the same but break every
// caller that looks for "Round 3".
export function EncounterRoundMeta({ encounter, isDm }: {
  encounter: EncounterWithCombatants;
  isDm: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="cf-vtt-meta">
      {encounter.status === 'running' && (
        <span className="tag tag-neutral">
          {encounter.turnPhase === 'lair'
            ? t('fight.header.roundLair', { round: encounter.round, init: LAIR_INITIATIVE_COUNT })
            : t('fight.header.round', { round: encounter.round })}
        </span>
      )}
      {/* Turn timer (issue #1935): DM-cockpit elapsed chip next to the round tag. Players
          get the same information (only once a limit is set) via PlayerVitalsHeader below,
          not here — see TurnElapsedChip's audience doc. Its limit is set in FightMoreMenu. */}
      {isDm && (
        <TurnElapsedChip
          turnStartedAt={encounter.turnStartedAt}
          turnTimerSeconds={encounter.turnTimerSeconds}
          audience="dm"
        />
      )}
    </div>
  );
}

/** The fight on paper: status, round and roster. */
export function EncounterPrintSheet({ encounter }: { encounter: EncounterWithCombatants }) {
  const { t } = useTranslation();
  return (
    <PrintOnly>
      <section className="cf-print-only cf-print-paper" aria-label={t('fight.print.sheet')}>
        <h1>{encounter.name}</h1>
        <p><strong>{t('fight.print.status')}</strong> {t(`encounters.status.${encounter.status}`)} · <strong>{t('fight.print.round')}</strong> {encounter.round}</p>
        <table className="cf-print-roster">
          <thead><tr><th>{t('fight.print.order')}</th><th>{t('fight.print.combatant')}</th><th>{t('fight.print.type')}</th><th>{t('fight.print.ac')}</th><th>{t('fight.print.hp')}</th><th>{t('fight.print.conditions')}</th><th>{t('fight.print.notes')}</th></tr></thead>
          <tbody>{encounter.combatants.map((combatant, index) => (
            <tr key={combatant.id}>
              <td>{combatant.initiative ?? '—'} / {index + 1}</td>
              <td>{combatant.name}</td>
              <td>{t(`fight.kind.${combatant.kind}`)}</td>
              <td>{combatant.eac != null || combatant.kac != null
                ? [combatant.eac != null ? `EAC ${combatant.eac}` : null, combatant.kac != null ? `KAC ${combatant.kac}` : null].filter(Boolean).join(' / ')
                : combatant.statblock?.ac ?? '—'}</td>
              <td>{combatant.hpCurrent == null || combatant.hpMax == null ? '—' : `${combatant.hpCurrent} / ${combatant.hpMax} / ${combatant.hpTemp ?? 0}`}</td>
              <td>{[
                ...combatant.conditions.map((condition) => adapterConditionLabel(t, condition)),
                combatant.deathState !== 'none'
                  ? t(DEATH_STATE_LABEL_KEY[combatant.deathState] ?? combatant.deathState)
                  : '',
              ].filter(Boolean).join(', ') || '—'}</td>
              <td aria-label={t('fight.print.notesFor', { name: combatant.name })} />
            </tr>
          ))}</tbody>
        </table>
      </section>
    </PrintOnly>
  );
}
