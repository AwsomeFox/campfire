/** The character sheet: the list of skills, and what one sees when it cannot be loaded. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { createMemoryRouter, Link, Outlet, RouterProvider } from 'react-router-dom';
import { Character, isCharacterSheetComplete, StarfinderAdapter } from '@campfire/schema';
import '../../src/i18n';
import CharacterPage from '../../src/features/characters/CharacterPage';
import { AsMember, campaign, installBrowserStubs, refusal, stubServer, type Route } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const aria = Character.parse({
  id: 7, campaignId: 1, name: 'Aria', ownerUserId: '1', stats: { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
});

function open(sheet: Route, ruleSystem = 'dnd5e') {
  const server = stubServer({
    'GET /campaigns': () => [campaign({ ruleSystem })],
    'GET /campaigns/1/notes': () => ({ items: [], nextCursor: null }),
    'GET /characters/7': sheet,
  });
  // The edit form asks the router before one leaves it, which needs a data router.
  const router = createMemoryRouter([{
    element: <AsMember role="player" characterId={7}><Link to="/c/1/characters/8">Go to Borin</Link><Outlet /></AsMember>,
    children: [{ path: '/c/:campaignId/characters/:characterId', element: <CharacterPage /> }],
  }], { initialEntries: ['/c/1/characters/7'] });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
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

test('Pathfinder 2e: the sheet has the saves and skills of the game, and a tap raises the rank', async () => {
  const sheet = {
    ...aria, level: 5, stats: { ...aria.stats, DEX: 14 }, saveProficiencies: ['STR' as const], saveRanks: { WIS: 'legendary' as const },
    skills: { Stealth: 'expertise' as const, Persuasion: 'proficient' as const },
  };
  const { sent, routes } = open(() => sheet, 'pf2e');
  routes['PATCH /characters/7'] = () => sheet;
  const saves = within(await screen.findByTestId('character-saving-throws'));
  expect(saves.getAllByRole('button', { name: /^Roll / }).map((b) => b.getAttribute('aria-label'))).toEqual([
    'Roll Fortitude save (+7)', 'Roll Reflex save (+9)', 'Roll Will save (+13)',
  ]);
  const skills = within(screen.getByTestId('character-skills'));
  expect(skills.getByRole('button', { name: 'Roll Stealth (+11)' })).toBeTruthy();
  expect(skills.getByRole('button', { name: 'Roll Diplomacy (+0)' })).toBeTruthy();
  expect(skills.queryByText('Insight')).toBeNull();
  expect(skills.getByText(/^From another game, not in Pathfinder 2e: Persuasion\./)).toBeTruthy();

  const saved = () => sent.filter((c) => c.method === 'PATCH').map((c) => c.body);
  fireEvent.click(saves.getByRole('button', { name: 'Reflex: trained. Activate for expert' }));
  await waitFor(() => expect(saved()).toEqual([{ saveRanks: { WIS: 'legendary', DEX: 'expert' } }]));
  // Nobody is untrained in a save, so after legendary comes trained.
  await waitFor(() => expect((saves.getByRole('button', { name: 'Will: legendary. Activate for trained' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(skills.getByRole('button', { name: 'Stealth: expert. Activate for master' }));
  await waitFor(() => expect(saved()[1]).toEqual({ skills: { Persuasion: 'proficient', Stealth: 'master' } }));
});

/** A sheet that keeps what is sent, as the server does. */
function openRanked(skills: Character['skills']) {
  let sheet: Character = { ...aria, level: 5, skills };
  const { sent, routes } = open(() => sheet, 'pf2e');
  routes['PATCH /characters/7'] = () => (sheet = { ...sheet, ...(sent.at(-1)!.body as Partial<Character>) });
  const rankButtons = () => within(screen.getByTestId('character-skills')).getAllByRole('button', { name: /Activate for/ }) as HTMLButtonElement[];
  const names = () => rankButtons().map((b) => b.getAttribute('aria-label')!.split(':')[0]);
  return {
    names,
    skills: () => sheet.skills,
    /** Taps the button at one place of the list, whichever skill is there by then. */
    tapAt: async (place: number) => {
      const before = sent.filter((c) => c.method === 'PATCH').length;
      fireEvent.click(rankButtons()[place]);
      await waitFor(() => expect(sent.filter((c) => c.method === 'PATCH')).toHaveLength(before + 1));
      await waitFor(() => expect(rankButtons().every((b) => !b.disabled)).toBe(true));
    },
  };
}

test('Pathfinder 2e: a skill stays in its place while its rank goes up', async () => {
  const sheet = openRanked({ Stealth: 'trained' });
  await screen.findByTestId('character-skills');
  const order = sheet.names();
  for (let tap = 0; tap < 3; tap++) await sheet.tapAt(order.indexOf('Medicine'));
  expect(sheet.skills()).toEqual({ Stealth: 'trained', Medicine: 'master' });
  expect(sheet.names()).toEqual(order);
});

test.each(['Warfare Lore', 'Persuasion'])('Pathfinder 2e: %s can go all the way round and back to trained', async (name) => {
  const sheet = openRanked({ Arcana: 'trained', [name]: 'trained' });
  const card = within(await screen.findByTestId('character-skills'));
  const order = sheet.names();
  for (let tap = 0; tap < 4; tap++) await sheet.tapAt(order.indexOf(name));
  // Off the sheet, but its row stays, says so, and cannot be rolled.
  expect(sheet.skills()).toEqual({ Arcana: 'trained' });
  expect(sheet.names()).toEqual(order);
  expect(card.queryByRole('button', { name: new RegExp(`^Roll ${name}`) })).toBeNull();
  expect(card.getByTestId('skills-removed').textContent).toContain(name);
  await sheet.tapAt(order.indexOf(name));
  expect(sheet.skills()).toEqual({ Arcana: 'trained', [name]: 'trained' });
  expect(card.queryByTestId('skills-removed')).toBeNull();
  expect(card.getByRole('button', { name: new RegExp(`^Roll ${name}`) })).toBeTruthy();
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

// The sheet's own form is the first on the page; the forms below it have a "Save" too.
const saveSheet = () => fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
const savedSheets = ({ sent }: ReturnType<typeof open>) => sent.filter(({ method }) => method === 'PATCH').map(({ body }) => body as Partial<Character>);

test('a Starfinder sheet takes both armor classes, and is complete with them', async () => {
  // Made with the older form: what it called KAC went to the ordinary armor class.
  const soldier = Character.parse({ ...aria, className: 'Soldier', ac: 14, hpMax: 12, status: 'draft' });
  expect(isCharacterSheetComplete(soldier, StarfinderAdapter)).toBe(false);
  const server = open(() => soldier, 'starfinder-1e');
  fireEvent.click(await screen.findByRole('button', { name: '✎ Edit sheet' }));
  const kac = screen.getByLabelText<HTMLInputElement>(/^KAC/);
  expect(kac.value).toBe('14');
  fireEvent.change(screen.getByLabelText(/^EAC/), { target: { value: '13' } });
  fireEvent.change(kac, { target: { value: '15' } });
  saveSheet();
  await waitFor(() => expect(savedSheets(server)).toHaveLength(1));
  const [saved] = savedSheets(server);
  expect(saved).toMatchObject({ eac: 13, kac: 15, ac: 15 });
  expect(isCharacterSheetComplete({ ...soldier, ...saved }, StarfinderAdapter)).toBe(true);
  // The form fills in KAC by itself, so KAC alone must not finish the sheet.
  expect(isCharacterSheetComplete({ ...soldier, ...saved, eac: null }, StarfinderAdapter)).toBe(false);
});

test('a sheet of another game has one armor class and sends no other', async () => {
  const server = open(() => ({ ...aria, ac: 14, hpMax: 12 }));
  fireEvent.click(await screen.findByRole('button', { name: '✎ Edit sheet' }));
  expect(screen.queryByLabelText(/^EAC/)).toBeNull();
  fireEvent.change(screen.getByLabelText(/^AC/), { target: { value: '15' } });
  saveSheet();
  await waitFor(() => expect(savedSheets(server)).toHaveLength(1));
  const [saved] = savedSheets(server);
  expect(saved.ac).toBe(15);
  expect(saved).not.toHaveProperty('eac');
  expect(saved).not.toHaveProperty('kac');
});

test('the sheet says that a score can be tapped only where one can', async () => {
  const hint = 'tap a score to roll a check';
  open(() => aria);
  expect(await screen.findByText(hint)).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Roll .*STR.* check/i })).toBeTruthy();
  for (const [sheet, game] of [
    // Open Legend rolls its own dice for a score, so the sheet offers no roll.
    [{ ...aria, stats: { agility: 5 } }, 'open-legend'],
    [{ ...aria, stats: {} }, 'dnd5e'],
    [{ ...aria, ownerUserId: '2' }, 'dnd5e'],
  ] as const) {
    cleanup();
    open(() => sheet, game);
    await screen.findByRole('heading', { name: 'Ability scores' });
    expect(screen.queryByRole('button', { name: /^Roll .* check/ })).toBeNull();
    expect(screen.queryByText(hint)).toBeNull();
  }
});
