/**
 * The ping sentences in the catalog (issue #2048): English and Arabic have the same shape, and
 * Arabic is a whole Arabic sentence. That the map log, the fight page and the table screen use
 * them is covered by BattleMap.readouts, RunSessionPage.fight and PlayerDisplayPage.ping in
 * `test/component`.
 */
import { expect, test } from '@playwright/test';
import i18next from 'i18next';
import encountersEn from '../../src/i18n/locales/en/encounters.json';
import encountersAr from '../../src/i18n/locales/ar/encounters.json';

const ARABIC = /[؀-ۿ]/;
const LATIN_LETTERS = /[A-Za-z]/;

test.describe('ping log + announcement localization (#2048)', () => {
  test('encounters.map.ping.log keys exist with matching interpolated shape in en and ar', () => {
    expect(encountersEn.encounters.map.ping.log.labeled).toBe('{{name}} pings: {{label}}');
    expect(encountersEn.encounters.map.ping.log.plain).toBe('{{name}} pinged the map');
    expect(encountersEn.encounters.map.ping.log.unknownSender).toBe('Someone');
    expect(encountersAr.encounters.map.ping.log.labeled).toContain('{{name}}');
    expect(encountersAr.encounters.map.ping.log.labeled).toContain('{{label}}');
    expect(encountersAr.encounters.map.ping.log.plain).toContain('{{name}}');
    expect(encountersAr.encounters.map.ping.log.unknownSender).toBeTruthy();
  });

  test('the ar values are genuine Arabic, not English placeholders', () => {
    const samples = [
      encountersAr.encounters.map.ping.log.labeled,
      encountersAr.encounters.map.ping.log.plain,
      encountersAr.encounters.map.ping.log.unknownSender,
    ];
    for (const value of samples) {
      expect(value, `expected Arabic script in: ${value}`).toMatch(ARABIC);
    }
    expect(encountersAr.encounters.map.ping.log.unknownSender).not.toBe(encountersEn.encounters.map.ping.log.unknownSender);
  });

  test('rendering the ar catalog produces a fully-Arabic sentence with no leftover English words', async () => {
    // This is the assertion the issue calls the meaningful one: a test that only checks the
    // English-rendered sentence passes against the bug, because the bug IS the English
    // sentence — it just happens to be correct in English. Render through the real `ar`
    // catalog instead and confirm no Latin-script fragment ("pings", "pinged", "Someone")
    // survives in the interpolated output.
    const translator = i18next.createInstance();
    await translator.init({
      resources: {
        en: { translation: encountersEn },
        ar: { translation: encountersAr },
      },
      lng: 'en',
      fallbackLng: 'en',
    });

    const enLabeled = translator.t('encounters.map.ping.log.labeled', { name: 'Zara', label: 'Danger' });
    expect(enLabeled).toBe('Zara pings: Danger');
    const enPlain = translator.t('encounters.map.ping.log.plain', { name: 'Zara' });
    expect(enPlain).toBe('Zara pinged the map');
    const enUnknown = translator.t('encounters.map.ping.log.labeled', {
      name: translator.t('encounters.map.ping.log.unknownSender'),
      label: 'Danger',
    });
    expect(enUnknown).toBe('Someone pings: Danger');

    await translator.changeLanguage('ar');
    // The intent label itself ("Danger") is caller-supplied and already resolved through
    // The intent label itself is caller-supplied and already resolved through
    // encounters.map.ping.intents.*. In this test both the name and label are passed in
    // Arabic script ('زارا', 'خطر'), so the whole resulting sentence is verified Arabic.
    const arLabeled = translator.t('encounters.map.ping.log.labeled', { name: 'زارا', label: 'خطر' });
    expect(arLabeled).toMatch(ARABIC);
    expect(arLabeled).not.toMatch(/pings/i);
    const arPlain = translator.t('encounters.map.ping.log.plain', { name: 'زارا' });
    expect(arPlain).toMatch(ARABIC);
    expect(arPlain).not.toMatch(/pinged/i);
    const arUnknown = translator.t('encounters.map.ping.log.unknownSender');
    expect(arUnknown).toMatch(ARABIC);
    expect(arUnknown).not.toMatch(/someone/i);
    // Strip the interpolated (still-Latin, caller-supplied) name/label out and confirm the
    // surrounding sentence itself carries no residual Latin letters.
    const arLabeledFrame = arLabeled.replace('زارا', '').replace('خطر', '');
    expect(arLabeledFrame, `expected no residual Latin letters in the sentence frame: ${arLabeledFrame}`).not.toMatch(LATIN_LETTERS);
    const arPlainFrame = arPlain.replace('زارا', '');
    expect(arPlainFrame, `expected no residual Latin letters in the sentence frame: ${arPlainFrame}`).not.toMatch(LATIN_LETTERS);
  });
});
