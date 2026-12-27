/**
 * How hard a fight is, in the reader's language.
 *
 * The server sends the numbers together with English sentences (`buildDifficultyExplanation` in
 * the schema). The page writes the same sentences from the numbers instead, so that they can be
 * translated; `difficultyText.unit.spec.ts` compares both in English.
 */
import type { TFunction } from 'i18next';
import type { EncounterDifficulty, EncounterPreview, EncounterWarning } from '@campfire/schema';
import { formatNumber } from '../../lib/format';

const points = (xp: number): string => formatNumber(Math.round(xp));

/** The game that cannot be rated. Only the server's label names it. */
function unratedGame(difficulty: EncounterDifficulty): string {
  return difficulty.label.replace(/^Not calculated for /, '');
}

export function difficultyLabel(t: TFunction, difficulty: EncounterDifficulty): string {
  if (difficulty.status === 'unsupported') return t('fightList.difficulty.unsupported', { system: unratedGame(difficulty) });
  if (difficulty.status === 'unknown') return t('fightList.difficulty.unknown');
  return difficulty.band ? t(`fightList.band.${difficulty.band}`) : difficulty.label;
}

export function difficultyExplanation(t: TFunction, difficulty: EncounterDifficulty): { headline: string; detail: string[] } {
  const { status, band, partySize, monsterCount, monstersMissingRating, multiplier } = difficulty;
  if (status === 'unsupported') {
    return {
      headline: difficultyLabel(t, difficulty),
      detail: [t('fightList.difficulty.noBudget', { system: unratedGame(difficulty) })],
    };
  }

  const adjusted = points(difficulty.adjustedXp);
  const limits = {
    easy: points(difficulty.thresholds.easy),
    medium: points(difficulty.thresholds.medium),
    hard: points(difficulty.thresholds.hard),
    deadly: points(difficulty.thresholds.deadly),
  };
  const caveats: string[] = [];
  if (partySize === 0 && monsterCount > 0) caveats.push(t('fightList.difficulty.noLevels'));
  if (monstersMissingRating > 0) caveats.push(t('fightList.difficulty.missing', { count: monstersMissingRating }));
  if (monsterCount >= 3 && difficulty.adjustedXp > 0) {
    caveats.push(t('fightList.difficulty.economy', { count: monsterCount, multiplier }));
  }

  if (status === 'unknown') {
    return { headline: t('fightList.difficulty.unknownHeadline'), detail: [t('fightList.difficulty.unknownHelp'), ...caveats] };
  }
  const headline =
    (band ?? 'trivial') === 'trivial' && partySize === 0
      ? t('fightList.difficulty.headline.trivialNoParty')
      : t(`fightList.difficulty.headline.${band ?? 'trivial'}`, { adjusted, ...limits });
  return {
    headline,
    detail: [
      partySize > 0 ? t('fightList.difficulty.party', { size: partySize, ...limits }) : t('fightList.difficulty.noParty'),
      monsterCount > 0
        ? t('fightList.difficulty.sum', { count: monsterCount, xp: points(difficulty.totalMonsterXp), multiplier, adjusted })
        : t('fightList.difficulty.noMonsters'),
      ...caveats,
    ],
  };
}

/** What to do when the difficulty cannot be measured. A sentence that is not known here stays as the server wrote it. */
export function previewHint(t: TFunction, hint: string): string {
  const system = /^(.+) has no built-in XP\/CR encounter budget/.exec(hint)?.[1];
  if (system) return t('fightList.hint.unsupported', { system });
  if (hint.startsWith('No active party members were found')) return t('fightList.hint.noParty');
  return hint;
}

export function previewWarning(t: TFunction, language: string, warning: EncounterWarning, preview: EncounterPreview): string {
  switch (warning.code) {
    case 'unsupported-system':
      return t('fightList.difficulty.noBudget', { system: unratedGame(preview.difficulty) });
    case 'missing-statblock': {
      const missing = preview.roster.filter((slot) => slot.hpMax === null || slot.cr === null);
      const names = new Intl.ListFormat(language, { type: 'unit' }).format(missing.slice(0, 5).map((slot) => slot.name));
      return t('fightList.warning.missing-statblock', { count: missing.length, names });
    }
    // The same code stands for two different remarks; the severity tells them apart.
    case 'action-economy':
    case 'swinginess':
      return t(`fightList.warning.${warning.code}-${warning.severity}`, {
        monsters: preview.roster.reduce((sum, slot) => sum + slot.count, 0),
        party: preview.party.length,
      });
    case 'band-miss':
      return t('fightList.warning.band-miss', {
        requested: t(`fightList.bandInText.${preview.targetBand}`),
        achieved: difficultyLabel(t, preview.difficulty),
      });
    default:
      return t(`fightList.warning.${warning.code}`, { defaultValue: warning.message });
  }
}
