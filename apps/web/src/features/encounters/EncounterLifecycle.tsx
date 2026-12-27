import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { Character, EncounterWithCombatants, HpResyncDirection, HpSyncConflict } from '@campfire/schema';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { filterPlayerSafeCombatants } from '../screen/playerSafe';
import { activeLifecycleStepId, encounterLifecycleSteps, playerGuidance, preparingGuidance } from './postCreateGuidance';

/** What to do next in this fight, and how far along it is. */
export function LifecycleGuidance({
  encounter,
  isDm,
  canDmWrite,
  characters,
  campaignHasCompendium,
  initiativeRollSupported,
  currentCombatantName,
}: {
  encounter: EncounterWithCombatants;
  isDm: boolean;
  canDmWrite: boolean;
  characters: Character[];
  campaignHasCompendium: boolean;
  initiativeRollSupported: boolean;
  currentCombatantName: string | undefined;
}) {
  const { t } = useTranslation();
  // Issue #431: preparing banner tailored to auto-added party / enemies / map / packs.
  const preparingSetupGuidance = useMemo(() => {
    if (encounter.status !== 'preparing') return null;
    return preparingGuidance(t, {
      partyCombatantCount: encounter.combatants.filter((c) => c.kind === 'character').length,
      enemyCombatantCount: encounter.combatants.filter((c) => c.kind === 'monster' || c.kind === 'npc').length,
      hasMap: encounter.mapAttachmentId != null,
      campaignHasActiveParty: characters.some((c) => c.status === 'active'),
      campaignHasCompendium,
      initiativeRollSupported,
    });
  }, [encounter, characters, campaignHasCompendium, initiativeRollSupported, t]);

  const visibleGuidanceCombatants = isDm
    ? encounter.combatants
    : filterPlayerSafeCombatants(encounter.combatants);
  const partyCombatantCount = visibleGuidanceCombatants.filter((c) => c.kind === 'character').length;
  const enemyCombatantCount = visibleGuidanceCombatants.filter((c) => c.kind === 'monster' || c.kind === 'npc').length;
  const needsInitCount = visibleGuidanceCombatants.filter((c) => c.initiative === null || c.initiative === undefined).length;
  const activeStepId = activeLifecycleStepId(encounter.status, {
    partyCombatantCount,
    enemyCombatantCount,
    needsInitiativeCount: needsInitCount,
  });
  const steps = (
    <ol
      aria-label={t('encounters.lifecycleSteps')}
      data-testid="encounter-lifecycle-checklist"
      style={{
        margin: 0,
        padding: 0,
        listStyle: 'none',
        display: 'flex',
        flexWrap: 'wrap',
        gap: 6,
        alignItems: 'center',
      }}
    >
      {encounterLifecycleSteps(initiativeRollSupported).map((step, i) => {
        const isActive = step.id === activeStepId;
        return (
          <li
            key={step.id}
            className={`tag ${isActive ? 'tag-accent' : 'tag-neutral'}`}
            style={{ fontSize: 10 }}
            title={t(step.detailKey)}
            aria-current={isActive ? 'step' : undefined}
            data-active={isActive ? 'true' : undefined}
          >
            {i + 1}. {t(step.labelKey)}
          </li>
        );
      })}
    </ol>
  );
  return (
    <div
      data-testid="encounter-preparing-guidance"
      data-lifecycle-orientation="true"
      className="text-muted"
      style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 6 }}
    >
      {canDmWrite && encounter.status === 'preparing' && preparingSetupGuidance ? (
        <>
          <p style={{ margin: 0 }}>{preparingSetupGuidance.lead}</p>
          <ol style={{ margin: 0, paddingInlineStart: 18, display: 'flex', flexDirection: 'column', gap: 2 }}>
            {preparingSetupGuidance.nextSteps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </>
      ) : (
        <p style={{ margin: 0 }} data-testid="encounter-status-guidance-lead">
          {playerGuidance(t, {
            status: encounter.status,
            currentCombatantName,
          })}
        </p>
      )}
      {/* The steps help while they still lie ahead. The page does not know whether this DM has
          finished a fight before, so they are folded in every fight that has started. */}
      {encounter.status === 'preparing' ? steps : (
        <details>
          <summary className="cursor-pointer" style={{ padding: '4px 0' }}>{t('encounters.lifecycleSteps')}</summary>
          {steps}
        </details>
      )}
    </div>
  );
}

/** Asks before a finished fight runs again, and which hit points to keep where sheet and fight differ. */
export function ReopenFightDialog({ conflicts, choices, onChoose, busy, onConfirm, onCancel }: {
  conflicts: HpSyncConflict[];
  choices: Record<number, HpResyncDirection>;
  onChoose: (combatantId: number, direction: HpResyncDirection) => void;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const reopenChoicesComplete =
    conflicts.length === 0 || conflicts.every((c) => choices[c.combatantId] != null);
  return (
    <ConfirmDialog
      title={t('encounters.run.reopenDialog.title')}
      body={
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <p style={{ margin: 0 }}>
            {t('encounters.run.reopenDialog.body')}
          </p>
          {conflicts.length === 0 ? (
            <p className="text-muted" style={{ margin: 0, fontSize: 13 }}>
              {t('encounters.run.reopenDialog.noConflicts')}
            </p>
          ) : (
            <div data-testid="hp-resync-conflicts" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {conflicts.map((c) => (
                <fieldset
                  key={c.combatantId}
                  style={{
                    margin: 0,
                    padding: '10px 12px',
                    border: '1px solid var(--color-divider)',
                    borderRadius: 'var(--radius-md)',
                  }}
                >
                  <legend style={{ fontWeight: 600, padding: '0 4px' }}>{c.name}</legend>
                  <p className="text-muted" style={{ margin: '0 0 8px', fontSize: 12.5 }}>
                    {t(c.combatant.hpTemp > 0 ? 'fight.reopen.combatTemp' : 'fight.reopen.combat', { hp: c.combatant.hpCurrent, temp: c.combatant.hpTemp })}
                    {' · '}
                    {t(c.sheet.hpTemp > 0 ? 'fight.reopen.sheetTemp' : 'fight.reopen.sheet', { hp: c.sheet.hpCurrent, temp: c.sheet.hpTemp })}
                  </p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {(
                      [
                        ['pull_sheet', t('fight.reopen.pullSheet')],
                        ['keep_combatant', t('fight.reopen.keepCombatant')],
                      ] as const
                    ).map(([value, label]) => (
                      <label
                        key={value}
                        style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 44, cursor: 'pointer' }}
                      >
                        <input
                          type="radio"
                          name={`hp-resync-${c.combatantId}`}
                          value={value}
                          checked={choices[c.combatantId] === value}
                          onChange={() => onChoose(c.combatantId, value)}
                        />
                        <span style={{ fontSize: 13 }}>{label}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              ))}
            </div>
          )}
        </div>
      }
      confirmLabel={t('encounters.run.reopenDialog.confirm')}
      pendingLabel={t('encounters.run.reopenDialog.pending')}

      busy={busy}
      confirmDisabled={!reopenChoicesComplete}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
