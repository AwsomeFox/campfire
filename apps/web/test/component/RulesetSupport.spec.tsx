/** The line that says what Campfire works out for a game, in the app and in the docs (rulesetSupport). */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { isImporterOnlyRuleSystemSlug, type CustomMechanicsProfile } from '@campfire/schema';
import i18n from '../../src/i18n';
import { RULE_SYSTEMS, rulesetSupport, rulesetSupportText } from '../../src/lib/rules';

const DOCS = readFileSync(resolve(__dirname, '../../../../website/docs/guides/compendium.md'), 'utf8').replace(/\s+/g, ' ');

const line = (slug: string, profile?: CustomMechanicsProfile) => rulesetSupportText(i18n.t, i18n.language, slug, profile);

afterEach(async () => {
  await i18n.changeLanguage('en');
});

test.each(RULE_SYSTEMS.filter((game) => !isImporterOnlyRuleSystemSlug(game.packSlug, true)))(
  'the docs say the same as the app about $label',
  (game) => {
    for (const slug of game.osrVariants?.map((variant) => variant.slug) ?? [game.packSlug]) {
      expect(DOCS).toContain(`- **${game.label}** — ${line(slug)}`);
    }
  },
);

test('D&D 5e is worked out in full; a game without an initiative roll or skills does not mention them', () => {
  expect(rulesetSupport('open5e-srd')).toMatchObject({ usesDnd5e: false, byHand: [] });
  const starforged = rulesetSupport('ironsworn-starforged');
  expect(starforged.worksOut).toEqual([]);
  expect(starforged.byHand).not.toContain('initiative');
  expect(starforged.byHand).not.toContain('skills');
});

test('a part where Campfire uses the rule of another game is by hand', () => {
  // Experience points: the table of D&D 3.5. Checks: d20 plus the ability, without the level
  // (13th Age), higher is better (old-school), one d20 for a dice pool (Open Legend).
  for (const slug of ['pathfinder-1e', 'starfinder-1e']) expect(rulesetSupport(slug).byHand).toContain('levelDue');
  for (const slug of ['archmage-srd', 'old-school-essentials', 'open-legend-srd']) expect(rulesetSupport(slug).byHand).toContain('checks');
  expect(rulesetSupport('open-legend-srd').byHand).toContain('initiative');
  // The same parts stay worked out where the rule is the game's own.
  expect(rulesetSupport('pf2e-srd').worksOut).toEqual(expect.arrayContaining(['initiative', 'checks', 'levelDue']));
  expect(rulesetSupport('pathfinder-1e').worksOut).toEqual(expect.arrayContaining(['initiative', 'checks']));
});

test('no game, or a pack Campfire does not know, says it counts as in D&D 5e; a homebrew system with its own rules does not', () => {
  const homebrew: CustomMechanicsProfile = {
    slug: 'my-game', label: 'My game', mechanicsSummary: 'Own rules', abilityTable: 'sw-banded', abilityCap: 3,
    saves: ['death', 'wand', 'paralysis', 'breath', 'spell'],
    acMode: 'ascending', acAnchor: 10, initiativeMode: 'group', initiativeDie: 6, initiativeUsesDexMod: false,
    tiebreak: 'dex-then-order', conditions: ['blinded'],
  };
  expect(line('')).toContain('counts as in D&D 5e');
  expect(line('my-game')).toContain('counts as in D&D 5e');
  expect(line('my-game', homebrew)).toMatch(/^Campfire works out: initiative/);
});

test('the line is in Arabic when the app is', async () => {
  await i18n.changeLanguage('ar');
  expect(line('archmage-srd')).toMatch(/^يحسب Campfire: المبادرة ورميات الهجوم\. /);
});
