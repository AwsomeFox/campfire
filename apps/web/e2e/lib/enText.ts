import i18next from 'i18next';
import auth from '../../src/i18n/locales/en/auth.json';
import battleMap from '../../src/i18n/locales/en/battleMap.json';
import common from '../../src/i18n/locales/en/common.json';
import dashboard from '../../src/i18n/locales/en/dashboard.json';
import encounters from '../../src/i18n/locales/en/encounters.json';
import fight from '../../src/i18n/locales/en/fight.json';
import fightList from '../../src/i18n/locales/en/fightList.json';
import getMap from '../../src/i18n/locales/en/getMap.json';
import home from '../../src/i18n/locales/en/home.json';
import quests from '../../src/i18n/locales/en/quests.json';
import secrecy from '../../src/i18n/locales/en/secrecy.json';

/** English texts, for tests that run without the app's own catalog loader. */
const texts = i18next.createInstance({
  lng: 'en',
  initAsync: false,
  interpolation: { escapeValue: false },
  resources: { en: { translation: { ...auth, ...battleMap, ...common, ...dashboard, ...encounters, ...fight, ...fightList, ...getMap, ...home, ...quests, ...secrecy } } },
});
void texts.init();

export const enText = texts.t;
