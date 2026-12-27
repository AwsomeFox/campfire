import i18next from 'i18next';
import auth from '../../src/i18n/locales/en/auth.json';
import dashboard from '../../src/i18n/locales/en/dashboard.json';
import home from '../../src/i18n/locales/en/home.json';

/** The English texts of the first pages, for tests that run without the app's own catalog loader. */
const texts = i18next.createInstance({
  lng: 'en',
  initAsync: false,
  interpolation: { escapeValue: false },
  resources: { en: { translation: { ...auth, ...dashboard, ...home } } },
});
void texts.init();

export const enText = texts.t;
