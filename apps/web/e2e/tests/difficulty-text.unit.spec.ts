/** The page writes the sentences about difficulty itself; in English they must stay the ones of the server. */
import { expect, test } from '@playwright/test';
import { buildDifficultyExplanation, computeDnd5eEncounterDifficulty, unsupportedEncounterDifficulty } from '@campfire/schema';
import { difficultyExplanation, difficultyLabel } from '../../src/features/encounters/difficultyText';
import { enText } from '../lib/enText';

const ratings: [string, number[], (number | null)[]][] = [
  ['trivial', [5, 5, 5, 5], [0]],
  ['easy', [3, 3, 3], [1, 0.25]],
  ['medium', [3, 3, 3], [2]],
  ['hard', [3, 3, 3], [3]],
  ['deadly, with a multiplier and an unrated monster', [3, 3, 3], [2, 2, 2, null]],
  ['a sum over a thousand', [12, 12, 12, 12], [15, 5]],
  ['two unrated monsters', [3], [1, null, null]],
  ['no party', [], [1]],
  ['no monsters', [3], []],
  ['nothing rated', [3], [null]],
  ['nobody at all', [], []],
];

for (const [name, partyLevels, monsterChallengeRatings] of ratings) {
  test(`the English text of the page is the text of the server: ${name}`, () => {
    const difficulty = computeDnd5eEncounterDifficulty({ partyLevels, monsterChallengeRatings });
    const { headline, detail } = buildDifficultyExplanation(difficulty);
    expect(difficultyExplanation(enText, difficulty)).toEqual({ headline, detail });
    expect(difficultyLabel(enText, difficulty)).toBe(difficulty.label);
  });
}

test('the same for a game that is not rated', () => {
  const difficulty = unsupportedEncounterDifficulty('Swords & Wizardry', { partyLevels: [3], monsterChallengeRatings: [1] });
  const { headline, detail } = buildDifficultyExplanation(difficulty);
  expect(difficultyExplanation(enText, difficulty)).toEqual({ headline, detail });
  expect(difficultyLabel(enText, difficulty)).toBe(difficulty.label);
});
