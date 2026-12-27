/** The character sheet read in Arabic. Its headings, buttons and messages used to stay English. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { Character } from '@campfire/schema';
import i18n from '../../src/i18n';
import { localeController } from '../../src/i18n/locale';
import CharacterPage from '../../src/features/characters/CharacterPage';
import { AsMember, campaign, installBrowserStubs, stubServer } from './support/fight';

// The discussion and the notes under the sheet are parts of their own, with their own texts.
vi.mock('../../src/features/comments/EntityDiscussion', () => ({ EntityDiscussion: () => null }));
vi.mock('../../src/components/NotesRail', () => ({ NotesRail: () => null }));

const speak = async (language: 'ar' | 'en') => { localeController.setPreference(language); await i18n.changeLanguage(language); };
beforeAll(installBrowserStubs);
beforeEach(() => speak('ar'));
afterEach(async () => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  await speak('en');
});

const at = '2026-01-01T00:00:00.000Z';
const hero = (over: object = {}) => Character.parse({
  id: 7, campaignId: 1, name: '7', ownerUserId: '1', className: '-', level: 1, xp: 900, hpMax: 20, hpCurrent: 10, ac: 14, speed: 30,
  stats: { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 }, spellSlots: { 1: { max: 2, used: 1 } },
  actions: [{ name: '8', kind: '', toHit: '+5', damage: '1d8+3', notes: '' }, { name: '9', kind: '', toHit: 'x', damage: '4', notes: '' }],
  resistances: ['5'], conditions: ['6'], createdAt: at, updatedAt: at, ...over,
});

function open(sheet: Character, role: 'dm' | 'player' = 'dm') {
  const server = stubServer({
    'GET /campaigns': () => [campaign({ ruleSystem: 'dnd5e', name: '1' })],
    'GET /campaigns/1/notes': () => ({ items: [], nextCursor: null }),
    'GET /characters/7': () => sheet,
    'PATCH /characters/7': () => sheet,
  });
  const router = createMemoryRouter([{
    element: <AsMember role={role} characterId={7}><Outlet /></AsMember>,
    children: [{ path: '/c/:campaignId/characters/:characterId', element: <CharacterPage /> }],
  }], { initialEntries: ['/c/1/characters/7'] });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return server;
}

/**
 * English words left on the page. The rule system gives its own words in English (abilities, skills, the names of
 * the values, rests, conditions). The dice log has its own texts.
 */
function englishWords(): string[] {
  const root = document.body.cloneNode(true) as HTMLElement;
  root.querySelectorAll('[data-testid="character-roll-feed"], [data-testid="rest-controls"], [data-testid="character-vitals"] .grid, [data-testid="character-skills"] .grid, datalist').forEach((el) => el.remove());
  const named = [...root.querySelectorAll('*')].flatMap((el) => ['aria-label', 'placeholder', 'title', 'alt'].map((name) => el.getAttribute(name) ?? ''));
  return [root.textContent ?? '', ...named].join('\n')
    // Common words and the way to the Trash are translated together with the pages before this one (#2500).
    .replace(/\brequired\b|\boptional\b|Return to list|Actions for/g, '')
    .replace(/Campfire|D&D Beyond|Markdown|Shift|PDF|longsword|simple|martial|\bAC\b|(?:STR|DEX|CON|INT|WIS|CHA)/g, '')
    .match(/[A-Za-z]{2,}/g) ?? [];
}

test.each(['play', 'build'])('the sheet, %s side', async (tab) => {
  open(hero());
  await screen.findByRole('heading', { level: 1, name: /7/ });
  fireEvent.click(screen.getByRole('tab', { name: tab === 'play' ? /اللعب/ : /البناء والملف/ }));
  expect(englishWords()).toEqual([]);
});

test('editing the sheet, an action, the spell slots and the story', async () => {
  open(hero({ actions: [] }));
  fireEvent.click(await screen.findByRole('button', { name: '✎ تعديل الورقة' }));
  expect(screen.getByLabelText(/أقصى نقاط حياة/)).toBeTruthy();
  expect(englishWords()).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'إلغاء' }));

  fireEvent.click(screen.getAllByRole('button', { name: '+ إضافة' })[1]); // the first one adds a condition
  fireEvent.click(screen.getByRole('button', { name: '✎ تعديل الخانات' }));
  fireEvent.click(screen.getByRole('button', { name: 'إضافة مقاومة' }));
  expect(screen.getByLabelText(/اسم الإجراء/)).toBeTruthy();
  expect(screen.getByLabelText(/نوع الضرر/)).toBeTruthy();
  expect(englishWords().filter((word) => !['longsword', 'slashing', 'fire'].includes(word))).toEqual([]);
});

test('the link to the party stash uses the name the inventory page shows', async () => {
  open(hero());
  await screen.findByRole('heading', { level: 1, name: /7/ });
  fireEvent.click(screen.getByRole('tab', { name: /البناء والملف/ }));
  const stash = i18n.t('inventory.partyStash');
  expect((await screen.findByRole('link', { name: /^عرض مخز/ })).textContent).toContain(stash);
  expect(i18n.t('inventory.filterOwner.party')).toBe(stash);
});
