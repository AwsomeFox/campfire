import { expect, test } from '@playwright/test';
import {
  ruleSystemAdapter,
  checkCatalogForAdapter,
  sortCheckCatalog,
  filterCheckCatalog,
  type CheckCatalogCharacter,
} from '@campfire/schema';

/**
 * Issue #2154: the filter behind the search box of the character sheet's Skills card, on the real
 * 5e list. The box itself: test/component/CharacterPage.spec.tsx.
 */

test.describe('filterCheckCatalog narrows a long skill list as you type (#2154)', () => {
  // The exact catalog `SkillsCard` builds for a 5e character: every skill, proficient
  // or not, favorites first (sortCheckCatalog). A blank 10s-across level-1 sheet so the
  // catalog is the full unproficient baseline.
  const adapter = ruleSystemAdapter('dnd5e');
  const character: CheckCatalogCharacter = {
    level: 1,
    stats: { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 },
    saveProficiencies: [],
    skills: {},
  };
  const allSkills = sortCheckCatalog(checkCatalogForAdapter(adapter, character)).filter(
    (c) => c.category === 'skill',
  );

  test('the full 5e skill list is long enough that finding one is the problem this solves', () => {
    // The 5e SRD's 18 skills are the motivating case for a search box.
    expect(allSkills.length).toBe(18);
  });

  test('an empty query leaves the whole list visible (the no-op filter)', () => {
    expect(filterCheckCatalog(allSkills, '')).toHaveLength(allSkills.length);
  });

  test('typing a label fragment narrows to label matches', () => {
    expect(filterCheckCatalog(allSkills, 'ath').map((s) => s.label)).toEqual(['Athletics']);
  });

  test('the filter is case-insensitive', () => {
    expect(filterCheckCatalog(allSkills, 'STEALTH').map((s) => s.label)).toEqual(['Stealth']);
  });

  test('a query matching the governing ability also surfaces skills (e.g. "wis")', () => {
    const wisdom = filterCheckCatalog(allSkills, 'wis');
    expect(wisdom.length).toBeGreaterThan(0);
    // Every result is governed by WIS — the ability-key branch of the filter, not label luck.
    for (const s of wisdom) expect(s.ability).toBe('WIS');
  });

  test('a query that matches nothing yields an empty list (the empty-state case)', () => {
    expect(filterCheckCatalog(allSkills, 'zzzzz')).toEqual([]);
  });
});
