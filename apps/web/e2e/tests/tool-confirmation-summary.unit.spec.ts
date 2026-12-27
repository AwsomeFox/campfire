/**
 * Pending tool-confirmation summaries (issue #1558).
 *
 * The summary is the whole point of the panel: a DM approving `update_character_hp` with no
 * further information is not making an informed decision. These cover the two properties that
 * make the summary safe to trust — it never guesses a name, and it never silently drops an argument.
 */
import { expect, test } from '@playwright/test';
import i18next from 'i18next';
import tableEn from '../../src/i18n/locales/en/table.json';
import tableAr from '../../src/i18n/locales/ar/table.json';
import { summariseToolConfirmation } from '../../src/features/ai-dm/toolConfirmationSummary';

const PARTY = { characterId: { name: 'Thorne' }, combatantId: { name: 'Mira' }, actorCombatantId: { name: 'Mira' } };

test.describe('summariseToolConfirmation (#1558)', () => {
  test.beforeAll(async () => {
    await i18next.init({
      lng: 'en',
      fallbackLng: 'en',
      resources: { en: { translation: tableEn }, ar: { translation: tableAr } },
    });
  });

  test('reads the arguments the tools really take', () => {
    const say = (tool: string, args: Record<string, unknown>) => summariseToolConfirmation(tool, args, PARTY);
    expect(say('update_character_hp', { characterId: 3, delta: -7 })).toEqual({ headline: 'Deal 7 damage to Thorne', omittedKeys: [] });
    expect(say('update_character_hp', { characterId: 3, delta: 4 }).headline).toBe('Heal Thorne for 4');
    expect(say('update_character_hp', { characterId: 3, set: 0 }).headline).toBe("Set Thorne's HP to 0");
    // Used to read "Clear all conditions on Thorne", the opposite of what was asked.
    expect(say('set_character_conditions', { characterId: 3, add: ['poisoned', 'prone'] })).toEqual({
      headline: 'Give Thorne: poisoned, prone',
      omittedKeys: [],
    });
    expect(say('set_character_conditions', { characterId: 3, add: ['prone'], remove: ['poisoned'] }).headline).toBe(
      'Give Thorne: prone · Remove from Thorne: poisoned',
    );
    expect(say('resolve_action', { encounterId: 1, actorCombatantId: 4, actionName: 'Dagger' }).headline).toBe(
      'Try out "Dagger" by Mira without applying it',
    );
    expect(say('resolve_action', { encounterId: 1, actorCombatantId: 4, actionName: 'Dagger', commit: true }).headline).toBe(
      'Apply "Dagger" by Mira',
    );
  });

  test('shows what a private message says, and says so when it is cut', () => {
    const args = { campaignId: 1, recipientUserId: '5', body: 'The <b>mayor</b> & his $t(x) lie.' };
    expect(summariseToolConfirmation('whisper_to_player', args)).toEqual({
      headline: 'Tell one player in private: "The <b>mayor</b> & his $t(x) lie."',
      omittedKeys: ['campaignId', 'recipientUserId'],
    });
    const long = summariseToolConfirmation('add_note', { body: 'x'.repeat(500) });
    expect(long.headline.length).toBeLessThan(200);
    expect(long.omittedKeys).toEqual(['body']);
  });

  test('speaks the language of the page', async () => {
    await i18next.changeLanguage('ar');
    try {
      for (const tool of Object.keys(tableEn.table.confirmations.action)) {
        const { headline } = summariseToolConfirmation(tool, {});
        expect(headline, tool).toMatch(/[\u0600-\u06FF]/);
        expect(headline, tool).not.toMatch(/[A-Za-z{}]/);
      }
      expect(summariseToolConfirmation('update_character_hp', { characterId: 3, delta: -7 }, PARTY).headline).toBe(
        'إلحاق 7 ضرر بـ \u2068Thorne\u2069',
      );
    } finally {
      await i18next.changeLanguage('en');
    }
  });

  test('reads as a decision, not a function call', () => {
    expect(summariseToolConfirmation('update_character_hp', { characterId: 3, hpDelta: -7 }, PARTY).headline)
      .toBe('Deal 7 damage to Thorne');
    expect(summariseToolConfirmation('update_character_hp', { characterId: 3, hpDelta: 4 }, PARTY).headline)
      .toBe('Heal Thorne for 4');
    expect(summariseToolConfirmation('update_character_hp', { characterId: 3, hpSet: 0 }, PARTY).headline)
      .toBe("Set Thorne's HP to 0");
    expect(summariseToolConfirmation('next_turn', {}, PARTY).headline).toBe('Advance to the next turn');
    expect(summariseToolConfirmation('remove_combatant', { combatantId: 4 }, PARTY).headline)
      .toBe('Remove Mira from the encounter');
  });

  test('says that it does not know who is meant, and never guesses (#2371)', () => {
    const { actorCombatantId, characterId } = PARTY;
    // A name for another argument says nothing about this one, although the number is the same.
    expect(summariseToolConfirmation('update_character_hp', { characterId: 3, delta: -3 }, { actorCombatantId }).headline)
      .toBe('Deal 3 damage to unknown character #3');
    expect(summariseToolConfirmation('remove_combatant', { combatantId: 3 }, { characterId }).headline)
      .toBe('Remove unknown combatant #3 from the encounter');
    expect(summariseToolConfirmation('award_xp', { characterId: 3, amount: 5 }).headline).toBe('Award 5 XP to unknown character #3');
  });

  test('says in which fight, unless it is the one on the screen (#2371)', () => {
    const names = { encounterId: { name: 'Cave' }, combatantId: { name: 'Goblin' } };
    expect(summariseToolConfirmation('remove_combatant', { encounterId: 9, combatantId: 8 }, names)).toEqual({
      headline: 'Remove Goblin from the encounter · Fight: Cave',
      omittedKeys: [],
    });
    expect(summariseToolConfirmation('update_combatant', { encounterId: 9, combatantId: 8 }, names)).toEqual({
      headline: 'Change Goblin · Fight: Cave',
      omittedKeys: [],
    });
    const seenIn = (id: number) => summariseToolConfirmation('begin_encounter', { encounterId: 9 }, names, id).headline;
    expect([seenIn(9), seenIn(8)]).toEqual(['Start the encounter', 'Start the encounter · Fight: Cave']);
  });

  test('says that hit points stop at the maximum, which another waiting change can still raise (#2477)', async () => {
    const names = { characterId: { name: 'Thorne', hpMax: 20 }, combatantId: { name: 'Ogre', hpMax: 30 } };
    const hero = () => summariseToolConfirmation('update_character_hp', { characterId: 3, set: 999 }, names);
    expect(hero()).toEqual({ headline: "Set Thorne's HP to 999, but not above the maximum (now 20)", omittedKeys: [] });
    expect(summariseToolConfirmation('update_combatant', { combatantId: 8, hpSet: 31 }, names).headline)
      .toBe("Set Ogre's HP to 31, but not above the maximum (now 30)");
    // A new maximum in the same change is certain, so the result is too. The rest is one click away.
    const ogre = { combatantId: { name: 'Ogre' } };
    const withNewMax = (hpSet: number) => summariseToolConfirmation('update_combatant', { combatantId: 8, hpSet, hpMax: 40 }, ogre);
    expect([withNewMax(35), withNewMax(50)]).toEqual([
      { headline: "Set Ogre's HP to 35", omittedKeys: ['hpMax'] },
      { headline: "Set Ogre's HP to 40", omittedKeys: ['hpMax'] },
    ]);
    await i18next.changeLanguage('ar');
    try {
      expect(hero().headline).toBe('ضبط نقاط حياة \u2068Thorne\u2069 على 999، دون تجاوز الحد الأقصى (الآن 20)');
    } finally {
      await i18next.changeLanguage('en');
    }
  });

  test('tells two with the same name apart (#2371)', () => {
    expect(summariseToolConfirmation('remove_combatant', { combatantId: 12 }, { combatantId: { name: 'Goblin', hp: { current: 0, max: 7 } } }).headline)
      .toBe('Remove Goblin (#12, HP 0 of 7) from the encounter');
  });

  /** Each call, the sentence, and the arguments that the card must still say are left out. */
  const check = (names: Parameters<typeof summariseToolConfirmation>[2], rows: Array<[string, Record<string, unknown>, string, string[]?]>) => {
    for (const [tool, args, headline, omittedKeys = []] of rows) {
      expect(summariseToolConfirmation(tool, args, names), headline).toEqual({ headline, omittedKeys });
    }
  };

  test('says what changes about a creature in the fight (#2380)', () => {
    const change = (rest: Record<string, unknown>, headline: string, omitted?: string[]) =>
      ['update_combatant', { combatantId: 8, ...rest }, headline, omitted] as [string, Record<string, unknown>, string, string[]?];
    check({ combatantId: { name: 'Goblin' }, removeConditionInstanceId: { name: 'prone' }, 'updateConditionInstance.id': { name: 'stunned' } }, [
      change({ hpDelta: -7 }, 'Deal 7 damage to Goblin'),
      change({ hpDelta: 4 }, 'Heal Goblin for 4'),
      change({ hpSet: 0 }, "Set Goblin's HP to 0"),
      change({ hpSet: 3, hpDelta: -7 }, 'Change Goblin', ['hpSet', 'hpDelta']),
      change({ hpDelta: -7, damageType: 'fire' }, 'Deal 7 damage to Goblin (fire, before resistances)'),
      change({ hpDelta: -9, damageType: 'fire', saveOutcome: 'half' }, 'Deal 9 damage to Goblin, halved by a saving throw (fire, before resistances)'),
      change({ hpDelta: -9, saveOutcome: 'full' }, 'Deal 9 damage to Goblin', ['saveOutcome']),
      // A critical hit counts the dice once more.
      change({ hpDelta: -9, isCrit: true, damageDice: 6 }, 'Deal 15 damage to Goblin'),
      change({ hpDelta: -9, isCrit: true }, 'Deal 9 damage to Goblin', ['isCrit']),
      change({ hpDelta: -9, damageDice: 6 }, 'Deal 9 damage to Goblin', ['damageDice']),
      change({ hpTemp: 5 }, "Set Goblin's temporary HP to 5"),
      change({ addConditions: ['blinded'], removeConditions: ['poisoned'] }, 'Give Goblin: blinded · Remove from Goblin: poisoned'),
      change({ addConditionInstance: { id: 'a', name: 'burning' } }, 'Give Goblin: burning'),
      change({ addConditionInstance: { id: 'a', name: 'burning', durationRounds: 3 } }, 'Give Goblin: burning', ['addConditionInstance']),
      change({ removeConditionInstanceId: 'x' }, 'Remove from Goblin: prone'),
      change({ updateConditionInstance: { id: 'y', durationRounds: 2 } }, 'Change "stunned" on Goblin', ['updateConditionInstance']),
      change({ conditionInstances: [] }, 'Remove all conditions from Goblin'),
      change({ conditionInstances: [{ id: 'a', name: 'burning' }], addConditionInstance: { id: 'b', name: 'prone' } }, "Set Goblin's conditions to: burning", ['conditionInstances', 'addConditionInstance']),
      change({ initiative: 17 }, "Set Goblin's initiative to 17"),
      change({ initiative: null }, "Clear Goblin's initiative"),
      change({ tokenX: 10, tokenY: 20 }, 'Move Goblin on the map', ['tokenX', 'tokenY']),
      change({ hpDelta: -2, initiative: 3, hpMax: 9 }, "Deal 2 damage to Goblin · Set Goblin's initiative to 3", ['hpMax']),
      change({ deathState: 'dead' }, 'Change Goblin', ['deathState']),
    ]);
    // The creature already has a condition with that id, so the new one takes its place.
    check({ combatantId: { name: 'Goblin' }, 'addConditionInstance.id': { name: 'Prone' } }, [
      change({ addConditionInstance: { id: 'c1', name: 'Stunned' } }, 'Give Goblin: Stunned · Remove from Goblin: Prone'),
      change({ addConditionInstance: { id: 'c1', name: 'prone' } }, 'Change "Prone" on Goblin', ['addConditionInstance']),
    ]);
    // A condition that the server does not find is left out, not made up.
    check({ combatantId: { name: 'Goblin' } }, [change({ removeConditionInstanceId: 'x' }, 'Change Goblin', ['removeConditionInstanceId'])]);
  });

  test('says who uses, rolls or rests (#2380)', () => {
    check({ combatantId: { name: 'Goblin' }, characterId: { name: 'Thorne' }, 'characterIds.0': { name: 'Thorne' }, 'characterIds.1': { name: 'Mira' } }, [
      // Without a number one is used.
      ['adjust_combatant_resource', { combatantId: 8, key: 'ki' }, `Use 1 of Goblin's "ki"`],
      ['adjust_combatant_resource', { combatantId: 8, spellLevel: 2, delta: -1 }, "Restore 1 of Goblin's level 2 spell slots"],
      ['adjust_combatant_resource', { combatantId: 8, key: 'ki', spellLevel: 2 }, "Use or restore a fighter's resource", ['combatantId', 'key', 'spellLevel']],
      ['adjust_spell_slots', { characterId: 3, level: 1, delta: 2 }, "Use 2 of Thorne's level 1 spell slots"],
      ['roll_combatant_initiative', { combatantId: 8 }, 'Roll initiative for Goblin'],
      ['roll_death_save', { combatantId: 8 }, 'Roll a death save for Goblin'],
      ['set_turn_state', { combatantId: 8, action: true }, 'Change what Goblin has used or readied this turn', ['action']],
      ['long_rest', { characterIds: [3, 4] }, 'Long rest for Thorne, Mira'],
      ['short_rest', { characterIds: [3], hitDice: [1] }, 'Short rest for Thorne', ['hitDice']],
    ]);
  });

  test('says who gets what after a fight (#2380)', () => {
    const names = { characterId: { name: 'Thorne' }, 'characterIds.0': { name: 'Thorne' }, 'characterIds.1': { name: 'Mira' }, itemId: { name: 'Potion' }, ruleEntryId: { name: 'Ogre' } };
    check(names, [
      ['award_xp', { amount: 50, characterIds: [3, 4, 5] }, 'Award 50 XP each to Thorne, Mira, unknown character #5'],
      ['award_xp', { amount: 50, characterIds: [3] }, 'Award 50 XP to Thorne'],
      ['award_xp', { amount: 50, characterId: 3 }, 'Award 50 XP to Thorne'],
      ['award_xp', { amount: 50 }, 'Award 50 XP to each active character'],
      ['award_xp', { amount: 50, characterIds: 'all' }, 'Award XP', ['amount', 'characterIds']],
      ['apply_encounter_aftermath_xp', { amount: 50 }, 'Award 50 XP to each character in the fight'],
      ['apply_encounter_aftermath_xp', { amount: 50, characterIds: [3, 4], milestoneNote: 'x' }, 'Award 50 XP each to Thorne, Mira', ['milestoneNote']],
      ['transfer_encounter_aftermath_loot', { itemId: 'loot-1', ownerType: 'character', characterId: 3 }, 'Give Thorne an item from the fight', ['itemId']],
      ['transfer_encounter_aftermath_loot', { itemId: 'loot-1', qty: 2 }, 'Put an item from the fight in the party stash', ['itemId', 'qty']],
      // Coins that the call does not name are given as well, so the numbers alone would be untrue.
      ['transfer_encounter_aftermath_loot', { transferCoins: { gp: 5 } }, 'Add coins from the fight to the party treasury', ['transferCoins']],
      ['adjust_treasury', { delta: { gp: 50, sp: 3 } }, 'Add to the party treasury: \u206850 gp\u2069, \u20683 sp\u2069'],
      ['adjust_treasury', { delta: { gp: -50 } }, 'Adjust the party treasury', ['delta']],
      ['add_inventory_item', { name: 'Potion', qty: 3, notes: 'red' }, 'Add "3 × Potion" to the party stash', ['notes']],
      ['update_inventory_item', { itemId: 6, qtyDelta: 2 }, 'Add 2 more of "Potion" to the inventory'],
      ['update_inventory_item', { itemId: 6, name: 'Elixir' }, 'Change "Potion" in the inventory', ['name']],
      ['add_combatant', { ruleEntryId: 5, kind: 'monster', count: 3 }, 'Add 3 × Ogre to the encounter', ['kind']],
      ['add_combatant', { kind: 'character', characterId: 3 }, 'Add Thorne to the encounter', ['kind']],
    ]);
  });

  test('reports every argument it did not put in the sentence', () => {
    // A summary that quietly dropped an argument would be worse than a JSON dump: the DM would
    // approve believing they had seen the whole call. `omittedKeys` is what lets the panel say
    // "there is more here" and offer the raw object.
    const s = summariseToolConfirmation(
      'update_character_hp',
      { characterId: 3, hpDelta: -7, reason: 'the trap in the vestibule', encounterId: 12 },
      PARTY,
    );
    expect(s.omittedKeys.sort()).toEqual(['encounterId', 'reason']);

    const clean = summariseToolConfirmation('update_character_hp', { characterId: 3, hpDelta: -7 }, PARTY);
    expect(clean.omittedKeys).toEqual([]);
  });

  test('an unmodelled tool is named honestly rather than narrated', () => {
    // Inventing a sentence for a shape we do not model would produce a summary a DM could not
    // trust. Naming the tool and deferring to the raw arguments is the honest failure.
    const s = summariseToolConfirmation('some_future_tool', { a: 1, b: 'x' });
    expect(s.headline).toBe('some_future_tool');
    expect(s.omittedKeys.sort()).toEqual(['a', 'b']);
  });

  test('handles malformed arguments without throwing', () => {
    // These come from a language model. Every branch has to survive the wrong type.
    for (const args of [
      { characterId: 'three', hpDelta: null },
      { characterId: 3, add: 'poisoned' },
      { characterId: 3, delta: -1, set: 4 },
      { actorCombatantId: {}, actionName: 42 },
      { combatantId: 4, addConditionInstance: null, conditionInstances: [null], updateConditionInstance: 'x', delta: null },
      { itemId: {}, transferCoins: 5, characterIds: ['x', null], amount: 5 },
      {},
    ] as Array<Record<string, unknown>>) {
      for (const tool of Object.keys(tableEn.table.confirmations.action)) {
        expect(() => summariseToolConfirmation(tool, args, PARTY)).not.toThrow();
        expect(summariseToolConfirmation(tool, args, PARTY).headline.length).toBeGreaterThan(0);
      }
    }
  });
});
