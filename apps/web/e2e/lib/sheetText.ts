import i18next from 'i18next';
import characterSheet from '../../src/i18n/locales/en/characterSheet.json';

/** The English texts of the character sheet, for tests that run without the app's own catalog loader. */
const texts = i18next.createInstance({
  lng: 'en',
  initAsync: false,
  interpolation: { escapeValue: false },
  resources: { en: { translation: characterSheet } },
});
void texts.init();

export const sheetText = texts.t;
