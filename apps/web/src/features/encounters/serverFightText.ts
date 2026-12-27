import type { ActionResolution } from '@campfire/schema';
import type { TFunction } from 'i18next';
import { adapterConditionLabel } from '../../lib/adapterVocabularyLabel';

/**
 * The server writes the fight log, the turn prompts and the result of an action as English
 * sentences, and older fights have them stored. These are the sentences it writes most often, so a
 * reader in another language gets them too. A sentence that is not here stays as it was written.
 */
const SENTENCES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^took (?<amount>\d+) damage$/, 'tookDamage'],
  [/^took (?<amount>\d+) damage \((?<note>.+)\)$/, 'tookDamageBecause'],
  [/^healed (?<amount>\d+) HP$/, 'healed'],
  [/^died$/, 'died'],
  [/^dropped to 0 HP$/, 'droppedToZero'],
  [/^marked dead$/, 'markedDead'],
  [/^marked stable at 0 HP$/, 'markedStable'],
  [/^became dying \(un-stabilized\)$/, 'becameDying'],
  [/^gained (?<condition>.+)$/, 'gained'],
  [/^cleared (?<condition>.+)$/, 'cleared'],
  [/^condition expired: (?<condition>.+) \(concentration broken\)$/, 'conditionExpiredConcentration'],
  [/^condition expired: (?<condition>.+)$/, 'conditionExpired'],
  [/^condition restored: (?<condition>.+)$/, 'conditionRestored'],
  [/^effect expired: (?<name>.+)$/, 'effectExpired'],
  [/^effect restored: (?<name>.+)$/, 'effectRestored'],
  [/^effect applied: (?<name>.+)$/, 'effectApplied'],
  [/^effect removed: (?<name>.+)$/, 'effectRemoved'],
  [/^initiative (?<formula>.+)$/, 'initiative'],
  [/^reordered in initiative$/, 'reordered'],
  [/^reordered in initiative \(now (?<value>-?[\d.]+)\)$/, 'reorderedNow'],
  [/^is delaying their turn$/, 'delaying'],
  [/^is no longer delaying$/, 'notDelaying'],
  [/^skipped \(down\)$/, 'skippedDown'],
  [/^ended their turn$/, 'endedTurn'],
  [/^requested to end their turn \(awaiting DM confirmation\)$/, 'askedToEndTurn'],
  [/^turn advance undone$/, 'turnUndone'],
  [/^Lair action \(initiative 20\)$/, 'lairAction'],
  [/^Combat started$/, 'combatStarted'],
  [/^readied an action: (?<action>.+)$/, 'readied'],
  [/^released their readied action$/, 'readiedReleased'],
  [/^began concentrating on (?<name>.+)$/, 'concentrating'],
  [/^concentration ended$/, 'concentrationEnded'],
  [/^passed concentration check \(DC (?<dc>\d+)\)$/, 'concentrationPassed'],
  [/^failed concentration check \(DC (?<dc>\d+)\); concentration ended$/, 'concentrationFailed'],
  [/^spent (?<count>\d+) Level (?<level>\d+) spell slot$/, 'slotSpent'],
  [/^restored (?<count>\d+) Level (?<level>\d+) spell slot$/, 'slotRestored'],
  [/^spent level-(?<level>\d+) spell slot$/, 'slotSpentByAction'],
  [/^spent (?<count>\d+) level (?<level>\d+) spell slot \((?<left>\d+) remaining\)$/, 'slotSpentLeft'],
  [/^spent (?<count>\d+) level (?<level>\d+) spell slots \((?<left>\d+) remaining\)$/, 'slotsSpentLeft'],
  [/^restored (?<count>\d+) level (?<level>\d+) spell slot \((?<left>\d+) remaining\)$/, 'slotRestoredLeft'],
  [/^restored (?<count>\d+) level (?<level>\d+) spell slots \((?<left>\d+) remaining\)$/, 'slotsRestoredLeft'],
  [/^spent (?<count>\d+) (?<resource>.+) \((?<used>\d+) used, (?<max>\d+) max\)$/, 'resourceSpentOf'],
  [/^restored (?<count>\d+) (?<resource>.+) \((?<used>\d+) used, (?<max>\d+) max\)$/, 'resourceRestoredOf'],
  [/^spent (?<count>\d+) (?<resource>.+)$/, 'resourceSpent'],
  [/^restored (?<count>\d+) (?<resource>.+)$/, 'resourceRestored'],
  [/^a limited-use ability recharges$/, 'recharged'],
  [/^a limited-use ability stays spent$/, 'notRecharged'],
  [/^limited-use ability recharge undone$/, 'rechargeUndone'],
  [/^'s statblock is revealed to players$/, 'statblockShown'],
  [/^'s statblock is hidden again$/, 'statblockHidden'],
  [/^'s controller was updated$/, 'controllerUpdated'],
  [/^'s controller was cleared$/, 'controllerCleared'],
  [/^Turn pointer reset to top of order on reopen \(previous current combatant missing\)$/, 'turnResetMissing'],
  [/^Turn pointer reset to top of order on reopen \(previous current combatant had no initiative\)$/, 'turnResetNoInitiative'],
  [/^Granted treasury$/, 'treasuryGranted'],
  [/^Granted treasury \((?<amounts>.+)\)$/, 'treasuryGrantedAmounts'],
  [/^Granted item: (?<item>.+) ×(?<count>[\d.]+)$/, 'itemGranted'],
  [/^Increased party item quantity by \+(?<count>[\d.]+)$/, 'itemIncreased'],
  [/^Updated party inventory$/, 'inventoryUpdated'],
  [/^used legendary action \((?<used>\d+)\/(?<max>\d+)\)$/, 'legendaryUsed'],
  [/^released legendary action \((?<used>\d+)\/(?<max>\d+)\)$/, 'legendaryReleased'],
  [/^limited-use ability uses set by DM$/, 'usesSet'],
  [/^death save counters edited: (?<successes>\d+) succ \/ (?<failures>\d+) fail$/, 'deathSavesEdited'],
  [/^escalation die override to \+(?<value>\d+)$/, 'escalationOverride'],
  [/^escalation die held at \+(?<value>\d+)$/, 'escalationHeld'],
  [/^escalation die round (?<round>\d+) default \+(?<value>\d+)$/, 'escalationRound'],
  [/^(?<count>\d+) token placements$/, 'tokensPlaced'],
  [/^(?<count>\d+) token placements undone$/, 'tokensPlacedUndone'],
  [/^used (?<action>.+)$/, 'used'],
  [/^undid (?<action>.+)$/, 'undid'],
  [/^(?<action>.+) \(to-hit\): (?<total>-?\d+) \[(?<dice>.+)\]$/, 'toHitRoll'],
  [/^(?<action>.+) \(to-hit\): (?<total>-?\d+) \[(?<dice>.+)\] — CRITICAL HIT! \(Nat 20\)$/, 'toHitRollCrit'],
  [/^(?<action>.+) \(to-hit\): (?<total>-?\d+) \[(?<dice>.+)\] — CRITICAL MISS! \(Nat 1\)$/, 'toHitRollFumble'],
  [/^(?<action>.+) \(damage\): (?<total>-?\d+) (?<icon>\S*) \[(?<dice>.+)\]$/, 'damageRoll'],
  [/^death save d20 roll 20: Natural 20! Revived with 1 HP!$/, 'deathSaveRevived'],
  [/^death save d20 roll 1: Natural 1! \(2 failures\) — totals: (?<successes>\d+) succ \/ (?<failures>\d+) fail(?<end> \((?:Dead|Stabilized)\))?$/, 'deathSaveNaturalOne'],
  [/^death save d20 roll (?<natural>\d+): Success \(rolled \d+\) — totals: (?<successes>\d+) succ \/ (?<failures>\d+) fail(?<end> \((?:Dead|Stabilized)\))?$/, 'deathSaveSuccess'],
  [/^death save d20 roll (?<natural>\d+): Failure \(rolled \d+\) — totals: (?<successes>\d+) succ \/ (?<failures>\d+) fail(?<end> \((?:Dead|Stabilized)\))?$/, 'deathSaveFailure'],
  [/^Down at 0 HP — roll a death saving throw\.$/, 'promptDeathSave'],
  [/^Stable at 0 HP — no death save needed unless it takes damage\.$/, 'promptStable'],
  [/^Take (?<amount>\d+) ongoing damage from (?<name>.+)\.$/, 'promptOngoing'],
  [/^Resolve ongoing damage from (?<name>.+)\.$/, 'promptOngoingUnknown'],
  [/^Regain (?<amount>\d+) HP from (?<name>.+)\.$/, 'promptRegain'],
  [/^Resolve regeneration from (?<name>.+)\.$/, 'promptRegainUnknown'],
  [/^Repeat (?<ability>.+) DC (?<dc>\d+) save against (?<name>.+) \(save ends\)\.$/, 'promptSaveDcEnds'],
  [/^Repeat (?<ability>.+) DC (?<dc>\d+) save against (?<name>.+)\.$/, 'promptSaveDc'],
  [/^Repeat (?<ability>.+) save against (?<name>.+) \(save ends\)\.$/, 'promptSaveEnds'],
  [/^Repeat (?<ability>.+) save against (?<name>.+)\.$/, 'promptSave'],
  [/^Condition (?<condition>.+) expires at the end of this turn\.$/, 'promptConditionExpires'],
  [/^(?<name>.+) expires at the end of this turn\.$/, 'promptExpires'],
  [/^(?<slot>.+) not yet used \((?<left>\d+) of (?<max>\d+) remaining\)\.$/, 'promptActionLeft'],
  [/^hits$/, 'hit'],
  [/^critically hits$/, 'critHit'],
  [/^misses$/, 'miss'],
  [/^critically misses$/, 'critMiss'],
  [/^(?<ability>.+) (?<mode>check|save) critically succeeds$/, 'critSucceeds'],
  [/^(?<ability>.+) (?<mode>check|save) critically fails$/, 'critFails'],
  [/^(?<ability>.+) (?<mode>check|save) succeeds$/, 'succeeds'],
  [/^(?<ability>.+) (?<mode>check|save) fails$/, 'fails'],
  [/^(?<amount>\d+) damage$/, 'damage'],
  [/^heals (?<amount>\d+)$/, 'heals'],
  [/^(?<amount>\d+) temp HP$/, 'tempHp'],
  [/^Nobody is affected\.$/, 'nobody'],
  [/^This action has no automatic effect: the DM must read its text\.$/, 'noAutomaticEffect'],
];

const TURN_SLOTS: Record<string, string> = {
  Action: 'action',
  Actions: 'actions',
  'Bonus Action': 'bonus',
  Reaction: 'reaction',
  Movement: 'movement',
};

/** The name of a part of a turn, as the rule system declares it in English. */
export function turnSlotLabel(t: TFunction, label: string): string {
  const key = TURN_SLOTS[label];
  return key ? t(`fight.slot.${key}`) : label;
}

const TURN_SLOT_HELP = ['action', 'bonus', 'reaction', 'movement', 'actions', 'oneAction', 'triggered'];

/** What a part of a turn is for. The rule systems share slots but not their explanations. */
export function turnSlotHelp(t: TFunction, help: string): string {
  const known = TURN_SLOT_HELP.find((key) => t(`fight.slotHelp.${key}`, { lng: 'en' }) === help);
  return known ? t(`fight.slotHelp.${known}`) : help;
}

/** One sentence of the server in the reader's language. */
export function serverFightText(t: TFunction, text: string): string {
  const sentence = text.trim();
  for (const [pattern, key] of SENTENCES) {
    const found = pattern.exec(sentence);
    if (!found) continue;
    const { condition, name, resource, slot, end, mode, ...rest } = found.groups ?? {};
    return t(`fight.serverText.${mode ? `${mode}.${key}` : key}`, {
      ...rest,
      condition: condition && adapterConditionLabel(t, condition),
      // Most effects are conditions too; any other name stays as it is.
      name: name && adapterConditionLabel(t, name),
      // The parts of a turn arrive as keys ("bonus"); any other resource has its own name.
      ...(resource && { name: t(`fight.serverText.cost.${resource}`, { defaultValue: resource }) }),
      slot: slot && turnSlotLabel(t, slot),
      end: end ? t(end === ' (Dead)' ? 'fight.serverText.endDead' : 'fight.serverText.endStable') : '',
    });
  }
  return sentence;
}

/** What an action does to one target: "hits — 7 damage, Prone". */
export function targetResultText(t: TFunction, playerText: string): string {
  const [verb, consequences] = playerText.split(/ — (.*)/s);
  if (!consequences) return serverFightText(t, playerText);
  const parts = consequences.split(', ').map((part) => {
    const text = serverFightText(t, part);
    return text === part ? adapterConditionLabel(t, part) : text;
  });
  return `${serverFightText(t, verb)} — ${parts.join(t('fight.serverText.listJoin'))}`;
}

/** The sentence that sums an action up, for the preview and for screen readers. */
export function actionResultText(t: TFunction, resolution: ActionResolution): string {
  const { actorName, actionName, playerSummary, targets } = resolution;
  const start = `${actorName} uses ${actionName}. `;
  if (!playerSummary.startsWith(start)) return playerSummary;
  const lines = playerSummary.slice(start.length).split(' | ').map((line) => {
    const target = targets.find((entry) => line === `${entry.name}: ${entry.playerText}`);
    return target
      ? t('fight.log.named', { name: target.name, text: targetResultText(t, target.playerText) })
      : serverFightText(t, line);
  });
  return `${t('fight.serverText.uses', { name: actorName, action: actionName })} ${lines.join(' | ')}`;
}
