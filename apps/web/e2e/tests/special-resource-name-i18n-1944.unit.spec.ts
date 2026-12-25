/**
 * The DM Award control and player Spend pip for the adapter-declared special resource
 * (5e inspiration / PF2e hero points, issue #1944) interpolated the adapter's raw
 * English `def.name` into otherwise-translated strings, instead of the translated name
 * `adapterResourceLabel` (`lib/adapterVocabularyLabel.ts`, issue #2053) already provides
 * and `CharacterPage`'s `AdapterResourceCard` already uses for the exact same resource.
 *
 * A test in English passes against the bug, because the bug IS the English string. This renders
 * the sentences through the real `ar` catalog. The controls themselves are in
 * test/component/AdapterNamesInArabic.spec.tsx.
 */
import { expect, test } from '@playwright/test';
import i18next from 'i18next';
import encountersEn from '../../src/i18n/locales/en/encounters.json';
import encountersAr from '../../src/i18n/locales/ar/encounters.json';
import { adapterResourceLabel } from '../../src/lib/adapterVocabularyLabel';

const ARABIC = /[؀-ۿ]/;
const LATIN_LETTERS = /[A-Za-z]/;

test.describe('special-resource control name localization (issue #1944 review)', () => {
  test('rendering the special-resource strings through the real ar catalog produces Arabic, not English', async () => {
    // This is the assertion that actually matters: a test that only checks the
    // English-rendered sentence passes against the bug, because the bug IS the English
    // sentence. Render through the real `ar` catalog instead and confirm no Latin-script
    // fragment survives — not just a translated frame wrapped around an English noun.
    const translator = i18next.createInstance();
    await translator.init({
      resources: { en: { translation: encountersEn }, ar: { translation: encountersAr } },
      lng: 'ar',
      fallbackLng: 'en',
    });
    const t = translator.t.bind(translator);

    const arInspiration = adapterResourceLabel(t, { key: 'inspiration', name: 'Inspiration' });
    expect(arInspiration).toMatch(ARABIC);
    expect(arInspiration).not.toMatch(/inspiration/i);

    const arHeroPoints = adapterResourceLabel(t, { key: 'heroPoints', name: 'Hero Points' });
    expect(arHeroPoints).toMatch(ARABIC);
    expect(arHeroPoints).not.toMatch(/hero/i);

    // Compose the actual sentence keys these call sites use, with the resource name
    // ALREADY translated per the fix — the whole rendered sentence must carry no Latin
    // letters at all, because the previously-untranslated word is translated too.
    const awardSentence = t('encounters.specialResource.award', { name: arInspiration });
    expect(awardSentence, `expected no residual Latin letters: ${awardSentence}`).not.toMatch(LATIN_LETTERS);
    expect(awardSentence).toMatch(ARABIC);

    const awardedAnnounceSentence = t('encounters.specialResource.awardedAnnounce', {
      name: arInspiration,
      combatantName: 'أيلا',
    });
    expect(awardedAnnounceSentence, `expected no residual Latin letters: ${awardedAnnounceSentence}`).not.toMatch(LATIN_LETTERS);

    const spendSentence = t('encounters.specialResource.spend', { name: arHeroPoints });
    expect(spendSentence, `expected no residual Latin letters: ${spendSentence}`).not.toMatch(LATIN_LETTERS);

    const spendConfirmSentence = t('encounters.specialResource.spendConfirm', { name: arHeroPoints });
    expect(spendConfirmSentence, `expected no residual Latin letters: ${spendConfirmSentence}`).not.toMatch(LATIN_LETTERS);

    const spentToastSentence = t('encounters.specialResource.spentToast', { name: arInspiration });
    expect(spentToastSentence, `expected no residual Latin letters: ${spentToastSentence}`).not.toMatch(LATIN_LETTERS);

    const availableSentence = t('encounters.specialResource.available', { available: 1, max: 1, name: arInspiration });
    expect(availableSentence, `expected no residual Latin letters: ${availableSentence}`).not.toMatch(LATIN_LETTERS);

    const receivedAnnounceSentence = t('encounters.specialResource.receivedAnnounce', { name: arHeroPoints });
    expect(receivedAnnounceSentence, `expected no residual Latin letters: ${receivedAnnounceSentence}`).not.toMatch(LATIN_LETTERS);
  });
});
