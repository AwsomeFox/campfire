import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import type { CampaignMember, Character, Combatant, EncounterWithCombatants, RulePack } from '@campfire/schema';
import { LEGENDARY_ACTION_SLOT, ruleSystemAdapter } from '@campfire/schema';
import { useAuth } from '../../app/auth';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { useCampaign } from '../../app/CampaignContext';
import { Card, EmptyState } from '../../components/ui';
import { queryKeys } from '../../lib/query';
import { AddCombatantPanel } from './combat/AddCombatantPanel';
import { CombatantRow, type CombatantRowProps } from './combat/CombatantRow';
import { CombatantStatblock } from './combat/CombatantStatblock';
import { dismissKillPrompt, shouldShowKillPrompt } from './combat/statblockReveal';
import { EncounterEndedSummary } from './FightCards';
import type { BattleMapProps } from './map/BattleMap';
import type { useCombatantChanges } from './useCombatantChanges';
import type { useCombatantRolls } from './useCombatantRolls';
import type { useHitPointQueue } from './useHitPointQueue';
import type { useInitiativeReorder } from './useInitiativeReorder';
import type { useTurnRowInView } from './useTurnRowInView';

const EMPTY_PACK_SLUGS: string[] = [];
const EMPTY_RULE_PACKS: RulePack[] = [];

type UseAction = NonNullable<CombatantRowProps['onUseMonsterAction']>;
type UseGroupAction = NonNullable<CombatantRowProps['onUseGroupAction']>;

/**
 * The Party tab of the fight page: everybody in the fight, one row each, and the panel to add
 * more. It keeps nothing itself, because the page takes it down while another fight loads:
 * whatever has to outlast that belongs to the page.
 */
export function PartyTab({
  encounter, campaignId, currentCombatantId,
  sheets: { characters, charactersById, ownedCharacterIds, sheetsInteractive, sheetsStatusLabel },
  rights: { canEditCombatant, canEditCombatantPermission, combatantWriteBlocked, riskyBlocked, reconcileBlocks },
  changes: { pendingCombatantIds, patchCombatant, requestDuplicateCombatant, patchCombatantTurnState },
  rolls: { rollDeathSave, deathSaveOutcome, rollCombatantInitiative },
  hitPoints: { changeHitPoints, hpFeedbackByCombatant },
  order: { getCombatantRowRef, buildReorderControls },
  actions: { onUseActionRequested, onUseGroupActionRequested, onApplyDamageRolled, targeting },
  killPrompts: { dismissedKillPromptIds, setDismissedKillPromptIds },
  rules: { installedPacks, rulesHintCompendiumAvailable },
  members, onAskToRemove, onError,
}: {
  encounter: EncounterWithCombatants;
  campaignId: number;
  /** Whose turn it is, while the fight runs. */
  currentCombatantId: number | undefined;
  /** The character sheets behind the combatants, and whether they are fresh enough to roll from. */
  sheets: {
    characters: Character[];
    charactersById: ReadonlyMap<number, Character>;
    ownedCharacterIds: ReadonlySet<number>;
    sheetsInteractive: boolean;
    sheetsStatusLabel: string | null;
  };
  /** Who may change whom, and what holds changes back at the moment. */
  rights: {
    canEditCombatant: (combatant: Combatant) => boolean;
    /** The same without the state of the connection: a held control stays in view. */
    canEditCombatantPermission: (combatant: Combatant) => boolean;
    combatantWriteBlocked: (combatant: Combatant) => boolean;
    /** True while the page is not live. */
    riskyBlocked: boolean;
    /** True while the page looks up what became of a lost answer. */
    reconcileBlocks: boolean;
  };
  changes: Pick<ReturnType<typeof useCombatantChanges>, 'pendingCombatantIds' | 'patchCombatant' | 'requestDuplicateCombatant' | 'patchCombatantTurnState'>;
  rolls: ReturnType<typeof useCombatantRolls>;
  hitPoints: {
    changeHitPoints: (combatantId: number, delta: number) => void;
    hpFeedbackByCombatant: ReturnType<typeof useHitPointQueue>['hpFeedbackByCombatant'];
  };
  order: {
    getCombatantRowRef: ReturnType<typeof useTurnRowInView>['getCombatantRowRef'];
    buildReorderControls: ReturnType<typeof useInitiativeReorder>['buildReorderControls'];
  };
  /** What a row starts and the page goes on with: an action, a group action, rolled damage. */
  actions: {
    onUseActionRequested: (combatantId: number, actorName: string, ...action: Parameters<UseAction>) => void;
    onUseGroupActionRequested: (combatantId: number, actorName: string, ...action: Parameters<UseGroupAction>) => void;
    onApplyDamageRolled: (amount: number, label: string, diceTotal: number | undefined, actorCombatantId: number) => void;
    /** The action that waits for its targets; the map chooses from the same. */
    targeting: BattleMapProps['targeting'];
  };
  /** For which fallen creatures the DM has answered whether to show their stats. */
  killPrompts: {
    dismissedKillPromptIds: ReadonlySet<number>;
    setDismissedKillPromptIds: (next: (dismissed: ReadonlySet<number>) => ReadonlySet<number>) => void;
  };
  rules: { installedPacks: RulePack[] | undefined; rulesHintCompendiumAvailable: boolean };
  members: CampaignMember[] | undefined;
  onAskToRemove: (combatantId: number) => void;
  onError: (message: string | null) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { me } = useAuth();
  const { isDm, canDmWrite } = useCampaignAccess();
  const campaign = useCampaign(campaignId);
  const eid = encounter.id;
  const myUserId = me?.user.id;
  const ruleSystem = campaign?.ruleSystem ?? null;
  const conditionSuggestions = useMemo(() => {
    const activeAdapter = ruleSystemAdapter(ruleSystem, campaign?.customMechanicsProfile);
    const seen = new Set<string>();
    return [...activeAdapter.conditions, ...(campaign?.conditionDefinitions ?? []).map((definition) => definition.name)].filter((name) => {
      const canonical = name.toLowerCase();
      if (seen.has(canonical)) return false;
      seen.add(canonical);
      return true;
    });
  }, [ruleSystem, campaign?.customMechanicsProfile, campaign?.conditionDefinitions]);

  return (
    <>
      {/* The outcome belongs with the roster it describes — and this is the tab an
          ended encounter opens on, whereas the Turn tab has no content once combat
          is over, so a summary parked there was effectively hidden. */}
      {encounter.status === 'ended' && <EncounterEndedSummary encounter={encounter} isDm={isDm} />}
      <Card density="compact" elev="sm" style={{ padding: '6px 0', gap: 0 }}>
        {sheetsStatusLabel && (
          <p
            className="text-muted"
            data-testid="inline-character-sheets-status"
            style={{ fontSize: 11, margin: 0, padding: '8px 14px 0' }}
            role="status"
            aria-live="polite"
          >
            {sheetsStatusLabel}
          </p>
        )}
        {encounter.combatants.length === 0 ? (
          <div style={{ padding: 16 }}>
            <EmptyState
              icon="crossed-swords"
              title={t('encounters.empty.noCombatants')}
              hint={
                isDm
                  ? characters.some((c) => c.status === 'active')
                    ? t('encounters.empty.noCombatantsHintDmActive')
                    : t('encounters.empty.noCombatantsHintDmNoParty')
                  : t('encounters.empty.noCombatantsHintPlayer')
              }
            />
          </div>
        ) : (
          encounter.combatants.map((c) => (
            <CombatantRow
              key={c.id}
              customMechanicsProfile={campaign?.customMechanicsProfile}
              rowRef={getCombatantRowRef(c.id)}
              encounterId={eid}
              combatant={c}
              hpFeedbackEvents={hpFeedbackByCombatant.get(c.id) ?? []}
              isCurrentTurn={c.id === currentCombatantId}
              colorVisionAssist={me?.user.colorVisionAssist ?? false}
              // Permission decides whether these controls MOUNT at all (issue #1746):
              // a genuinely unauthorized viewer (wrong owner, ended encounter) never sees
              // them. Whether the sync gate currently blocks writes is a separate, transient
              // signal passed via `syncBlocked` so the row can render disabled instead of
              // unmounting — see CombatantRow's `syncBlocked` prop. Named `canEditPermission`,
              // not `canEdit` (Devin review finding): every write-control consumer inside
              // CombatantRow must consult BOTH this and `syncBlocked`, and the old name read
              // as if permission alone were sufficient.
              isDm={isDm}
              myUserId={myUserId}
              canEditPermission={canEditCombatantPermission(c)}
              // Issue #1914: the DM-only controls on this row (identity edit, remove,
              // initiative, duplicate) are mounted only for `canDmWrite` regardless of
              // this value, so `combatantWriteBlocked` — which can relax below
              // `riskyBlocked` for a player's OWNED row via a same-outage
              // 'own-combatant' override — never exposes anything beyond that row's own
              // HP/temp HP, death saves, and conditions. Every other row (not owned)
              // and every DM row (unaffected — a 'dm' override already covers it) sees
              // exactly `riskyBlocked`, unchanged.
              syncBlocked={combatantWriteBlocked(c)}
              turnTopologyBlocked={riskyBlocked}
              canEditIdentity={canDmWrite && encounter.status !== 'ended'}
              reorder={buildReorderControls(c)}
              // Issue #1926: a non-DM viewer mounts the same compendium statblock viewer
              // once the DM has revealed this combatant — the ruleEntryId link itself is
              // not campaign-secret (unchanged by this issue; see /rules/entries/:id), so
              // the server-enforced gate here is `statblockRevealed`, not `isDm`.
              statblock={(isDm || c.statblockRevealed) && c.ruleEntryId != null ? <CombatantStatblock ruleEntryId={c.ruleEntryId} ruleSystem={ruleSystem} customMechanicsProfile={campaign?.customMechanicsProfile} campaignId={campaignId} /> : undefined}
              showKillPrompt={isDm && shouldShowKillPrompt(c, dismissedKillPromptIds)}
              onDismissKillPrompt={() => setDismissedKillPromptIds((prev) => dismissKillPrompt(prev, c.id))}
              canRemove={canDmWrite}
              // Issue #1944: DM-only Award for the adapter-declared special resource
              // (5e inspiration / PF2e hero points). Same DM-write gate as canRemove —
              // CombatantRow additionally requires a resolvable character and an
              // adapter that declares one of SPECIAL_RESOURCE_KEYS before it mounts.
              canAwardSpecialResource={canDmWrite}
              // The catalog is a DM-readable GET even after archival. Its roll controls
              // remain disabled whenever the campaign is not writable or combat ended.
              canViewCreatureChecks={isDm}
              canRollCreatureChecks={canDmWrite && encounter.status !== 'ended'}
              onDuplicate={canDmWrite && encounter.status !== 'ended' && (c.kind === 'monster' || c.kind === 'npc')
                ? () => requestDuplicateCombatant(c, encounter.combatants.map((combatant) => combatant.name))
                : undefined}
              canSetInitiative={canDmWrite && encounter.status !== 'ended'}
              running={encounter.status === 'running'}
              character={
                c.characterId != null && (isDm || ownedCharacterIds.has(c.characterId))
                  ? charactersById.get(c.characterId) ?? null
                  : null
              }
              openCardByDefault={
                c.characterId != null &&
                c.id === currentCombatantId &&
                (isDm || ownedCharacterIds.has(c.characterId))
              }
              openCardOnActiveTurn={
                c.characterId != null &&
                c.id === currentCombatantId &&
                (isDm || ownedCharacterIds.has(c.characterId))
              }
              // Omit campaignId while sheets are stale so click-to-roll cannot use obsolete mods (#421),
              // and until a player's own character has the active turn. The DM may always override.
              campaignId={
                sheetsInteractive &&
                canEditCombatant(c) &&
                (canDmWrite || (encounter.status === 'running' && c.id === currentCombatantId))
                  ? campaignId
                  : undefined
              }
              routeCampaignId={campaignId}
              // Issue #1898 review: the statblock read is a plain GET, not a write —
              // it has none of the staleness/edit-permission concerns campaignId above
              // guards against, so it must not go `undefined` (and 404 for homebrew) in
              // exactly the read-only/offline states this prop exists to detect. Always
              // the real route campaign id.
              onRollError={onError}
              onApplyDamage={(amount, label, diceTotal) => onApplyDamageRolled(amount, label, diceTotal, c.id)}
              onUseAction={
                c.characterId != null &&
                canEditCombatant(c) &&
                (canDmWrite || (encounter.status === 'running' && c.id === currentCombatantId))
                  ? // Issue #1901: CharacterStatCard now hands back the SERVER's merged
                    // action index (sheet actions + equipped-item actions) plus its
                    // name/spec directly — no more re-deriving them from
                    // `ch.actions[actionIndex]`, which silently missed anything past
                    // the raw sheet's length.
                    (actionIndex, actionName, spec) => onUseActionRequested(c.id, c.name, actionIndex, actionName, spec)
                  : undefined
              }
              onUseMonsterAction={
                // Permission-only mount (issue #1746): the sync gate disables the rendered
                // "Use" buttons via `syncBlocked` below rather than unmounting the list.
                canEditCombatantPermission(c) && c.characterId == null && (c.kind === 'monster' || c.kind === 'npc')
                  ? (actionIndex, actionName, spec) => onUseActionRequested(c.id, c.name, actionIndex, actionName, spec)
                  : undefined
              }
              // Issue #1922: identical gating to `onUseMonsterAction` above — DM-only
              // (`canEditCombatantPermission` reduces to `canDmWrite` once `characterId`
              // is null), monster/npc rows only. The sync gate disables the rendered
              // button the same way, via `disabledReason` inside `CombatantActionsList`.
              onUseGroupAction={
                canEditCombatantPermission(c) && c.characterId == null && (c.kind === 'monster' || c.kind === 'npc')
                  ? (actionIndex, actionName, spec, action) => onUseGroupActionRequested(c.id, c.name, actionIndex, actionName, spec, action)
                  : undefined
              }
              busy={pendingCombatantIds.has(c.id) || reconcileBlocks}
              conditionSuggestions={conditionSuggestions}
              conditionDefinitions={campaign?.conditionDefinitions}
              conditionSourceOptions={canDmWrite ? encounter.combatants.map((source) => ({ id: source.id, name: source.name })) : [{ id: c.id, name: c.name }]}
              defaultConditionSourceCombatantId={currentCombatantId ?? c.id}
              ruleSystem={ruleSystem}
              rulesHintCampaignId={campaignId}
              rulesHintCompendiumAvailable={rulesHintCompendiumAvailable}
              onHpDelta={(delta) => changeHitPoints(c.id, delta)}
              onSetTempHp={(value) => patchCombatant(eid, c.id, { hpTemp: value })}
              onSetDeathSaves={(patch) => patchCombatant(eid, c.id, patch)}
              onRollDeathSave={() => rollDeathSave(c)}
              deathSaveOutcome={deathSaveOutcome?.combatantId === c.id ? deathSaveOutcome.outcome : null}
              onRollInitiative={() => rollCombatantInitiative(c)}
              onSetInitiative={(value) => patchCombatant(eid, c.id, { initiative: value })}
              onClearInitiative={() => patchCombatant(eid, c.id, { initiative: null })}
              onAddCondition={(cond) => patchCombatant(eid, c.id, { addConditions: [cond] })}
              onRemoveCondition={(cond) => patchCombatant(eid, c.id, { removeConditions: [cond] })}
              onRename={(name) => patchCombatant(eid, c.id, { name })}
              onSetHpMax={(value) => patchCombatant(eid, c.id, { hpMax: value })}
              onSetTokenSize={(size) => patchCombatant(eid, c.id, { tokenSize: size })}
              onPatchCombatant={(patch, targetEncounterId) => patchCombatant(targetEncounterId, c.id, patch)}
              members={members}
              onSetControllerUserId={canDmWrite ? (userId) => patchCombatant(eid, c.id, { controllerUserId: userId }) : undefined}
              onPatchSourceTurnState={
                canDmWrite || c.id === currentCombatantId
                  ? (sourceCombatantId, patch) => patchCombatantTurnState(sourceCombatantId, patch)
                  : undefined
              }
              legendaryActions={c.legendaryActions}
              onUseLegendary={
                canDmWrite && c.legendaryActions
                  ? () => patchCombatantTurnState(c.id, { useSlot: LEGENDARY_ACTION_SLOT })
                  : undefined
              }
              onReleaseLegendary={
                canDmWrite && c.legendaryActions && c.legendaryActions.used > 0
                  ? () => patchCombatantTurnState(c.id, { releaseSlot: LEGENDARY_ACTION_SLOT })
                  : undefined
              }
              onRemove={() => onAskToRemove(c.id)}
              targeting={targeting ? { legal: targeting.legalIds.includes(c.id), selected: targeting.selectedIds.includes(c.id), declared: targeting.declared, atCapacity: targeting.atCapacity, onToggle: () => targeting.onToggle(c.id) } : null}
            />
          ))
        )}
      </Card>
      {canDmWrite && encounter.status !== 'ended' && (
        <AddCombatantPanel
          encounterId={eid}
          campaignId={campaignId}
          characters={characters}
          existingCombatantCharacterIds={new Set(encounter.combatants.map((c) => c.characterId).filter((id): id is number => id != null))}
          rulePack={campaign?.ruleSystem || ''}
          enabledPackSlugs={campaign?.enabledPackSlugs ?? EMPTY_PACK_SLUGS}
          installedPacks={installedPacks ?? EMPTY_RULE_PACKS}
          customMechanicsProfile={campaign?.customMechanicsProfile}
          onAdded={() => queryClient.invalidateQueries({ queryKey: queryKeys.encounter(eid) })}
        />
      )}
    </>
  );
}
