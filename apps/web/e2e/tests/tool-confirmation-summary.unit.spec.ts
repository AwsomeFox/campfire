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
    expect(say('award_xp', { campaignId: 1, characterIds: [3, 4], amount: 50 }).headline).toBe('Award 50 XP to some characters');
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
        'إلحاق 7 ضرر بـ Thorne',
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
      headline: 'Change a combatant · Fight: Cave',
      omittedKeys: ['combatantId'],
    });
    const seenIn = (id: number) => summariseToolConfirmation('begin_encounter', { encounterId: 9 }, names, id).headline;
    expect([seenIn(9), seenIn(8)]).toEqual(['Start the encounter', 'Start the encounter · Fight: Cave']);
  });

  test('tells two with the same name apart (#2371)', () => {
    expect(summariseToolConfirmation('remove_combatant', { combatantId: 12 }, { combatantId: { name: 'Goblin', hp: { current: 0, max: 7 } } }).headline)
      .toBe('Remove Goblin (#12, HP 0 of 7) from the encounter');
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
      {},
    ] as Array<Record<string, unknown>>) {
      for (const tool of ['update_character_hp', 'set_character_conditions', 'apply_action', 'award_xp']) {
        expect(() => summariseToolConfirmation(tool, args, PARTY)).not.toThrow();
        expect(summariseToolConfirmation(tool, args, PARTY).headline.length).toBeGreaterThan(0);
      }
    }
  });
});
