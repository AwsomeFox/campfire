/** The character sheet: the list of skills, and what one sees when it cannot be loaded. */
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Link, Route as At, Routes } from 'react-router-dom';
import { Character } from '@campfire/schema';
import '../../src/i18n';
import CharacterPage from '../../src/features/characters/CharacterPage';
import { AsMember, campaign, installBrowserStubs, refusal, renderInApp, stubServer, type Route } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const aria = Character.parse({
  id: 7, campaignId: 1, name: 'Aria', ownerUserId: '1', stats: { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
});

function open(sheet: Route) {
  const server = stubServer({
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1/notes': () => ({ items: [], nextCursor: null }),
    'GET /characters/7': sheet,
  });
  renderInApp(
    <AsMember role="player" characterId={7}>
      <Link to="/c/1/characters/8">Go to Borin</Link>
      <Routes><At path="/c/:campaignId/characters/:characterId" element={<CharacterPage />} /></Routes>
    </AsMember>,
    '/c/1/characters/7',
  );
  return server;
}

test('typing in the search box of the skills leaves only the skills that match', async () => {
  open(() => aria);
  const search = await screen.findByRole('searchbox', { name: "Search Aria's skills" });
  const card = within(screen.getByTestId('character-skills'));
  const shown = () => card.queryAllByRole('button', { name: /^Roll / }).map((button) => button.getAttribute('aria-label'));
  expect(shown()).toHaveLength(18);
  fireEvent.change(search, { target: { value: 'ath' } });
  expect(shown()).toEqual(['Roll Athletics (+0)']);
  fireEvent.change(search, { target: { value: 'zzz' } });
  expect(shown()).toEqual([]);
  expect(card.getByText('No skills match “zzz”.')).toBeTruthy();
  fireEvent.change(search, { target: { value: '' } });
  expect(shown()).toHaveLength(18);
});

test('a sheet that could not be loaded is not called missing, and one can try again', async () => {
  const { routes } = open(() => refusal(500, { message: 'The server is busy.' }));
  expect(await screen.findByText('The server is busy.')).toBeTruthy();
  expect(screen.queryByText('Character not found')).toBeNull();
  routes['GET /characters/7'] = () => aria;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('heading', { level: 1, name: /Aria/ })).toBeTruthy();
});

test('going on to a character that cannot be loaded does not leave the first sheet on the page', async () => {
  const { routes } = open(() => aria);
  await screen.findByRole('heading', { level: 1, name: /Aria/ });
  routes['GET /characters/8'] = () => refusal(500, { message: 'The server is busy.' });
  fireEvent.click(screen.getByRole('link', { name: 'Go to Borin' }));
  expect(await screen.findByText('The server is busy.')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: /Aria/ })).toBeNull();
});
