/**
 * Pending tool-confirmation summaries (issue #1558).
 *
 * The summary is the whole point of the panel: a DM approving `update_character_hp` with no
 * further information is not making an informed decision. These cover the two properties that
 * make the summary safe to trust — it cannot print a name the client was never given, and it
 * never silently drops an argument.
 */
import { expect, test } from '@playwright/test';
import i18next from 'i18next';
import tableEn from '../../src/i18n/locales/en/table.json';
import tableAr from '../../src/i18n/locales/ar/table.json';
import {
  buildToolArgNameLookup,
  summariseToolConfirmation,
} from '../../src/features/ai-dm/toolConfirmationSummary';

const PARTY = buildToolArgNameLookup([
  { id: 3, name: 'Thorne' },
  { id: 4, name: 'Mira' },
]);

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

  test('renders an id it cannot resolve AS an id, never as a guess', () => {
    // THE LEAK-SAFETY PROPERTY. The lookup is built from reads the viewer already made under
    // their own permissions, and this module cannot fetch. So a DM-hidden NPC that the client
    // was never given renders as `#99` — there is no code path by which its name could appear
    // here, whatever shape the AI put in the arguments.
    const s = summariseToolConfirmation('update_character_hp', { characterId: 99, hpDelta: -3 }, PARTY);
    expect(s.headline).toBe('Deal 3 damage to #99');
    expect(s.headline).not.toContain('Thorne');
  });

  test('works with no lookup at all', () => {
    expect(summariseToolConfirmation('update_character_hp', { characterId: 3, hpDelta: -7 }).headline)
      .toBe('Deal 7 damage to #3');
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

  test('buildToolArgNameLookup skips rows without both an id and a name', () => {
    const lookup = buildToolArgNameLookup([
      { id: 1, name: 'Ana' },
      { id: 2, name: '   ' },
      { id: undefined, name: 'Nobody' },
      null,
      undefined,
    ]);
    expect(lookup).toEqual({ 1: 'Ana' });
  });
});
