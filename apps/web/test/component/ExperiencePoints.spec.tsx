/** Experience points on the sheet, the Party page and after a fight, for games that count them in different ways. */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route as Page, Routes } from 'react-router-dom';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Character, PartyCharacter, type EncounterAftermath } from '@campfire/schema';
import i18n from '../../src/i18n';
import CharacterPage from '../../src/features/characters/CharacterPage';
import PartyPage from '../../src/features/characters/PartyPage';
import { EncounterAftermathPanel } from '../../src/features/encounters/EncounterAftermathPanel';
import { AsMember, campaign, installBrowserStubs, refusal, renderInApp, stubServer, type Route } from './support/fight';

// The sheet asks the router before one leaves its form, which needs a data router. No form is open here.
vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useBlocker: () => ({ state: 'unblocked' }),
}));

beforeAll(installBrowserStubs);
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('en');
});

const MEDIUM = /This is the medium experience table/;

function show(page: ReactElement, path: string, at: string, ruleSystem: string, level: number, xp: number, routes: Record<string, Route> = {}) {
  const hero = Character.parse({
    id: 7, campaignId: 1, name: 'Aria', level, xp, hpCurrent: 9, hpMax: 9,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const aftermath: EncounterAftermath = {
    encounterId: 1, campaignId: 1, outcome: { rounds: 1, dead: [], downed: [], survivors: [] }, recapDraft: '', combatLogHighlights: [],
    xp: { supported: false, suggestedPartyTotal: null, suggestedPerCharacter: null, undistributedXp: null, difficultyLabel: 'Unknown', warnings: [] },
    xpAwardedAt: null, xpAwarded: false, milestoneMode: true,
    loot: { items: [], coins: { cp: 0, sp: 0, ep: 0, gp: 0, pp: 0 }, coinsClaimed: false },
    difficulty: {} as EncounterAftermath['difficulty'],
    handoffs: {
      recapPath: '/recap', awardXpPath: '/c/1/party?action=award-xp', inventoryPath: '/inventory',
      questPath: null, sessionPath: null, encounterLogPath: '/log',
    },
    questId: null, sessionId: null, locationId: null, dismissedAt: null,
  };
  const server = stubServer({
    'GET /campaigns': () => [campaign({ ruleSystem })],
    'GET /campaigns/1/notes': () => ({ items: [], nextCursor: null }),
    'GET /characters/7': () => hero,
    'GET /campaigns/1/characters': () => [hero],
    'GET /campaigns/1/characters/roster': () => [PartyCharacter.parse(hero)],
    'GET /encounters/1/aftermath': () => aftermath,
    ...routes,
  });
  renderInApp(<AsMember role="dm"><Routes><Page path={path} element={page} /></Routes></AsMember>, at);
  return server;
}
const openSheet = async (ruleSystem: string, level: number, xp: number) => {
  const server = show(<CharacterPage />, '/c/:campaignId/characters/:characterId', '/c/1/characters/7?tab=build', ruleSystem, level, xp);
  return { ...server, card: within(await screen.findByTestId('character-xp')) };
};
const openParty = async (ruleSystem: string, level: number, xp: number, query = '') => {
  const server = show(<PartyPage />, '/c/:campaignId/party', `/c/1/party${query}`, ruleSystem, level, xp);
  await screen.findByRole('link', { name: /Aria/ });
  return server;
};

test('a Pathfinder 1e sheet counts with the medium table and says so', async () => {
  const { card } = await openSheet('pathfinder-1e', 4, 14_999);
  expect(await card.findByText(MEDIUM)).toBeTruthy();
  expect(card.getByText(/^1 XP to level 5\./)).toBeTruthy();
  expect(card.queryByText('Ready to level up')).toBeNull();
  cleanup();
  const ready = await openSheet('pathfinder-1e', 4, 15_000);
  expect(await ready.card.findByText('Ready to level up')).toBeTruthy();
});

test('a character who took a level early keeps it, and nothing is sent to the server', async () => {
  // 10,000 points were enough for level 5 with the old table, and are not with the right one.
  const { card, sent } = await openSheet('pathfinder-1e', 5, 10_000);
  expect(await card.findByText(/^13,000 XP to level 6\./)).toBeTruthy();
  expect(card.queryByText('Ready to level up')).toBeNull();
  expect(sent.filter(({ method }) => method !== 'GET')).toEqual([]);
});

test('Starfinder 1e has one table, so its sheet speaks of no other', async () => {
  const { card } = await openSheet('starfinder-1e', 1, 1_300);
  expect(await card.findByText('Ready to level up')).toBeTruthy();
  expect(card.queryByText(MEDIUM)).toBeNull();
});

test('the Party page says that a level-up is due only with enough points', async () => {
  await openParty('pathfinder-1e', 4, 14_999);
  expect(screen.queryByText('⬆ Level up')).toBeNull();
  cleanup();
  await openParty('pathfinder-1e', 4, 15_000);
  expect((await screen.findByText('⬆ Level up')).title).toMatch(MEDIUM);
});

test('13th Age has no experience points: the sheet shows the level only, and it can still go up', async () => {
  const { card } = await openSheet('archmage-srd', 3, 500);
  expect(await card.findByText('This game has no experience points. Level up when your DM says so.')).toBeTruthy();
  expect(card.getByRole('heading', { name: 'Level' })).toBeTruthy();
  expect(card.getByRole('button', { name: '⬆ Level up' })).toBeTruthy();
  expect(card.queryByText(/500|XP/)).toBeNull();
  expect(card.queryByRole('textbox')).toBeNull();
  cleanup();
  const top = await openSheet('archmage-srd', 10, 0);
  expect(await top.card.findByText('Level 10 is the highest level in this game.')).toBeTruthy();
});

test('13th Age offers no points on the Party page, also not through a link', async () => {
  await openParty('archmage-srd', 3, 0, '?action=award-xp');
  expect((await screen.findAllByText('Rest party')).length).toBeGreaterThan(0);
  expect(screen.queryByText(/XP/)).toBeNull();
  cleanup();
  await openParty('dnd5e', 3, 0, '?action=award-xp');
  expect(await screen.findByRole('heading', { name: 'Award party XP' })).toBeTruthy();
});

test('the link after a fight opens the form with the active characters selected, and keeps what the DM then selects', async () => {
  const { routes, to } = show(<PartyPage />, '/c/:campaignId/party', '/c/1/party?action=award-xp&amount=50', 'dnd5e', 3, 0, {
    // The page knows the campaign before it knows the characters, as in the browser.
    'GET /campaigns/1/characters/roster': () => new Promise((resolve) => { setTimeout(() => resolve([]), 50); }),
  });
  const aria = () => screen.getByRole<HTMLInputElement>('checkbox', { name: /^Select Aria/ });
  expect(await screen.findByRole('button', { name: 'Award XP to 1 recipient' })).toBeTruthy();
  expect(aria().checked).toBe(true);

  fireEvent.click(aria());
  const before = to('GET', '/campaigns/1/characters').length;
  const [hero] = routes['GET /campaigns/1/characters']!({ method: 'GET', path: '', body: undefined }) as Character[];
  routes['GET /campaigns/1/characters'] = () => [{ ...hero!, xp: 25 }];
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(to('GET', '/campaigns/1/characters').length).toBeGreaterThan(before));
  expect(await screen.findByText('25')).toBeTruthy();
  expect(aria().checked).toBe(false);
});

test('the form also selects them when the characters arrive only at the second try', async () => {
  const { routes } = show(<PartyPage />, '/c/:campaignId/party', '/c/1/party?action=award-xp', 'dnd5e', 3, 0, {
    'GET /campaigns/1/characters/roster': () => refusal(500),
  });
  const retry = await screen.findByRole('button', { name: 'Retry' });
  routes['GET /campaigns/1/characters/roster'] = () => [];
  fireEvent.click(retry);
  expect(await screen.findByRole('button', { name: 'Award XP to 1 recipient' })).toBeTruthy();
});

test('after a fight, only a game with experience points links to the form for them', async () => {
  const panel = <EncounterAftermathPanel campaignId={1} encounterId={1} />;
  show(panel, '/', '/', 'pathfinder-1e', 1, 0);
  expect(await screen.findByRole('link', { name: /^Award XP/ })).toBeTruthy();
  cleanup();
  show(panel, '/', '/', 'archmage-srd', 1, 0);
  await screen.findByRole('link', { name: /^Distribute loot/ });
  expect(screen.queryByRole('link', { name: /^Award XP/ })).toBeNull();
});

test('the new sentences are in Arabic when the app is', async () => {
  await i18n.changeLanguage('ar');
  const { card } = await openSheet('archmage-srd', 3, 0);
  expect(await card.findByText(/لا توجد نقاط خبرة في هذه اللعبة/)).toBeTruthy();
});
