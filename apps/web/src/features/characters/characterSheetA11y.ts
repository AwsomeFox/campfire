/**
 * Character sheet control accessible names (issue #448).
 *
 * Pure helpers so unit specs can pin vocabulary without mounting the page, and
 * so save/skill/XP/HP controls stay consistent if a future roll catalog (#415)
 * reuses the same labels.
 */

import type { TFunction } from 'i18next';
import type { SkillRank } from '@campfire/schema';
import type { Ability } from '../../lib/characterStats';

export type SkillProficiencyRank = SkillRank | 'none';

/** Accessible name for a saving-throw proficiency toggle (pressed = proficient). */
export function saveProficiencyLabel(t: TFunction, ability: Ability, proficient: boolean): string {
  return t(proficient ? 'characterSheet.saves.selected' : 'characterSheet.saves.notSelected', { ability });
}

/** Accessible name for a skill proficiency cycle control (none → proficient → expertise). */
export function skillProficiencyLabel(t: TFunction, skillName: string, rank: SkillProficiencyRank): string {
  // A rule system may rank a skill in its own words ("untrained"); those count as not proficient here.
  const known = rank === 'expertise' || rank === 'proficient' ? rank : 'none';
  return t('characterSheet.skills.cycle', { skill: skillName, rank: t(`characterSheet.skills.rank.${known}`) });
}

/** Contextual HP delta button name, matching Party QuickHp wording. */
export function hpDeltaLabel(
  t: TFunction,
  characterName: string,
  step: number,
  hpCurrent: number,
  hpMax: number,
): string {
  const abs = Math.abs(step);
  return t(step < 0 ? 'characterSheet.hp.down' : 'characterSheet.hp.up', {
    name: characterName, step: abs, big: abs * 5, current: hpCurrent, max: hpMax,
  });
}

export function hpFullHealLabel(t: TFunction, characterName: string, hpMax: number): string {
  return t('characterSheet.hp.fullFor', { name: characterName, max: hpMax });
}
