/** The character sheet: the list of skills, and what one sees when it cannot be loaded. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { createMemoryRouter, Link, Outlet, RouterProvider } from 'react-router-dom';
import { Character, CharacterAction, isCharacterSheetComplete, StarfinderAdapter } from '@campfire/schema';
import '../../src/i18n';
import { hasInFlightActions } from '../../src/lib/reloadGuard';
import { useLeftPageError } from '../../src/components/LeftPageError';
import CharacterPage from '../../src/features/characters/CharacterPage';
import { AsMember, campaign, installBrowserStubs, refusal, stubServer, type Route } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(async () => {
  // A save goes on after its page is gone, and the next test opens the same character.
  await waitFor(() => expect(hasInFlightActions()).toBe(false));
  await new Promise((resolve) => setTimeout(resolve, 0));
  cleanup();
  vi.unstubAllGlobals();
});

const aria = Character.parse({
  id: 7, campaignId: 1, name: 'Aria', ownerUserId: '1', stats: { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
});

const LeftPageError = () => useLeftPageError();

function open(sheet: Route, ruleSystem = 'dnd5e') {
  const server = stubServer({
    'GET /campaigns': () => [campaign({ ruleSystem })],
    'GET /campaigns/1/notes': () => ({ items: [], nextCursor: null }),
    'GET /characters/7': sheet,
  });
  // The edit form asks the router before one leaves it, which needs a data router.
  const router = createMemoryRouter([{
    element: <AsMember role="player" characterId={7}>
      <Link to="/c/1/characters/8">Go to Borin</Link><Link to="/c/1/characters/7">Go to Aria</Link><Link to="/c/1/party">Go to the party</Link>
      <LeftPageError />
      <Outlet />
    </AsMember>,
    children: [{ path: '/c/:campaignId/characters/:characterId', element: <CharacterPage /> }, { path: '/c/1/party', element: 'The party' }],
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
  await waitFor(() => expect(saved()).toEqual([{ saveRanks: { WIS: 'legendary', DEX: 'expert' }, expectedUpdatedAt: sheet.updatedAt }]));
  // Nobody is untrained in a save, so after legendary comes trained.
  expect(saves.getByRole('button', { name: 'Will: legendary. Activate for trained' })).toBeTruthy();
  fireEvent.click(skills.getByRole('button', { name: 'Stealth: expert. Activate for master' }));
  await waitFor(() => expect(saved()[1]).toMatchObject({ skills: { Persuasion: 'proficient', Stealth: 'master' } }));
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
  server.routes['PATCH /characters/7'] = ({ body }) => ({ ...soldier, ...(body as Partial<Character>) });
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
  server.routes['PATCH /characters/7'] = ({ body }) => ({ ...aria, ...(body as Partial<Character>) });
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

/** One sheet that two people have open. As on the server, a list or a record is kept as sent. */
function openShared(start: Partial<Character> = {}, ruleSystem = 'dnd5e') {
  let sheet: Character = { ...aria, level: 5, ...start };
  const write = (fields: Partial<Character>) => {
    sheet = { ...sheet, ...fields, stats: { ...sheet.stats, ...fields.stats }, updatedAt: new Date(Date.parse(sheet.updatedAt) + 1000).toISOString() };
    return sheet;
  };
  const server = open(() => sheet, ruleSystem);
  const patch: Route = ({ body }) => {
    const { expectedUpdatedAt, ...fields } = body as Partial<Character> & { expectedUpdatedAt?: string };
    if (expectedUpdatedAt && expectedUpdatedAt !== sheet.updatedAt) {
      return refusal(409, { code: 'STALE_WRITE', message: 'stale', expectedUpdatedAt, currentUpdatedAt: sheet.updatedAt });
    }
    return write(fields);
  };
  server.routes['PATCH /characters/7'] = patch;
  return { ...server, patch, sheet: () => sheet, someoneElseSaves: write };
}

const strike = (name: string) => CharacterAction.parse({ name });
const press = (name: string | RegExp, place = 0) => fireEvent.click(screen.getAllByRole('button', { name })[place]);

test.each<[string, string, Partial<Character>, Partial<Character>, () => void, Partial<Character>]>([
  ['a skill', 'dnd5e', {}, { skills: { Arcana: 'expertise' } },
    () => press(/^Medicine proficiency/), { skills: { Arcana: 'expertise', Medicine: 'proficient' } }],
  ['the rank of a skill', 'pf2e', { skills: { 'Warfare Lore': 'trained' } }, { skills: { 'Warfare Lore': 'master' } },
    () => press(/^Medicine: untrained/), { skills: { 'Warfare Lore': 'master', Medicine: 'trained' } }],
  ['a saving throw', 'dnd5e', {}, { saveProficiencies: ['STR'] },
    () => press(/^WIS save proficiency/), { saveProficiencies: ['STR', 'WIS'] }],
  ['the rank of a save', 'pf2e', {}, { saveRanks: { CON: 'master' } },
    () => press(/^Will: trained/), { saveRanks: { CON: 'master', WIS: 'expert' } }],
  ['weapon training', 'dnd5e', { weaponProficiencies: { simple: 'trained' } }, { weaponProficiencies: { simple: 'trained', martial: 'trained' } },
    () => fireEvent.change(screen.getByLabelText('simple training'), { target: { value: 'remove' } }), { weaponProficiencies: { martial: 'trained' } }],
  ['a resistance', 'dnd5e', { resistances: ['cold'] }, { resistances: ['cold', 'fire'] },
    () => press('Remove resistant to cold'), { resistances: ['fire'] }],
  ['an action', 'dnd5e', { actions: [strike('Bow'), strike('Axe')] }, { actions: [strike('Curse'), strike('Bow'), strike('Axe')] },
    () => press('Remove Bow'), { actions: [strike('Curse'), strike('Axe')] }],
])('changing %s keeps what someone else saved in the meantime', async (_what, game, start, theirs, tap, wanted) => {
  const server = openShared(start, game);
  await screen.findByRole('heading', { level: 1, name: /Aria/ });
  server.someoneElseSaves(theirs);
  tap();
  await waitFor(() => expect(server.sheet()).toMatchObject(wanted));
  for (const [field, value] of Object.entries(wanted)) expect(server.sheet()[field as keyof Character]).toEqual(value);
});

test('the number of spell slots is changed only where one typed, and spent slots stay spent', async () => {
  const server = openShared({ spellSlots: { 1: { max: 4, used: 0 }, 2: { max: 3, used: 0 } } });
  fireEvent.click(await screen.findByRole('button', { name: '✎ Edit slots' }));
  server.someoneElseSaves({ spellSlots: { 1: { max: 4, used: 2 }, 2: { max: 3, used: 1 }, 3: { max: 2, used: 0 } } });
  fireEvent.change(screen.getByDisplayValue('3'), { target: { value: '2' } });
  press('Save');
  await waitFor(() => expect(server.sheet().spellSlots).toEqual({ 1: { max: 4, used: 2 }, 2: { max: 2, used: 1 }, 3: { max: 2, used: 0 } }));
});

test('the form of the sheet saves only what one changed in it', async () => {
  const server = openShared({ hpMax: 30 });
  fireEvent.click(await screen.findByRole('button', { name: '✎ Edit sheet' }));
  server.someoneElseSaves({ level: 6, hpMax: 38, stats: { ...aria.stats, STR: 12 } });
  fireEvent.change(screen.getByLabelText(/^Species/), { target: { value: 'Elf' } });
  fireEvent.change(within(screen.getByTestId('character-sheet-edit')).getByLabelText(/^WIS/), { target: { value: '14' } });
  saveSheet();
  await waitFor(() => expect(server.sheet()).toMatchObject({ species: 'Elf', level: 6, hpMax: 38, stats: { ...aria.stats, STR: 12, WIS: 14 } }));
});

const openForm = async () => {
  fireEvent.click(await screen.findByRole('button', { name: '✎ Edit sheet' }));
  return within(screen.getByTestId('character-sheet-edit'));
};

test.each(['dnd5e', 'pf2e', 'open-legend', 'starforged', 'osr'])('%s: a character made with only a name can be filled in bit by bit', async (game) => {
  const server = openShared({ status: 'draft', level: 1, hpMax: 0, hpCurrent: 0, stats: {} }, game);
  fireEvent.change((await openForm()).getByLabelText(/^Species/), { target: { value: 'Elf' } });
  saveSheet();
  await waitFor(() => expect(screen.queryByTestId('character-sheet-edit')).toBeNull());
  expect(savedSheets(server)).toEqual([{ species: 'Elf', expectedUpdatedAt: aria.updatedAt }]);
});

test('one score can be saved while the others are empty, but a score cannot be emptied', async () => {
  const server = openShared({ stats: { STR: 12 } });
  let form = await openForm();
  fireEvent.change(form.getByLabelText(/^WIS/), { target: { value: '14' } });
  saveSheet();
  await waitFor(() => expect(screen.queryByTestId('character-sheet-edit')).toBeNull());
  expect(server.sheet().stats).toEqual({ STR: 12, WIS: 14 });
  form = await openForm();
  fireEvent.change(form.getByLabelText(/^STR/), { target: { value: '' } });
  saveSheet();
  expect(await form.findByText('Enter a number.')).toBeTruthy();
  expect(savedSheets(server)).toHaveLength(1);
});

test('the open form counts as changed only once one types in it', async () => {
  const server = openShared();
  const form = await openForm();
  const asks = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  server.someoneElseSaves({ level: 6, species: 'Dwarf' });
  press(/^Medicine proficiency/);
  expect(await screen.findByText('Dwarf')).toBeTruthy();
  await idle();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(asks()).toBe(false);
  expect(form.queryByText('Unsaved changes')).toBeNull();
  fireEvent.change(form.getByLabelText(/^Background/), { target: { value: 'Sailor' } });
  expect(asks()).toBe(true);
  saveSheet();
  await waitFor(() => expect(screen.queryByTestId('character-sheet-edit')).toBeNull());
  expect(server.sheet()).toMatchObject({ level: 6, species: 'Dwarf', background: 'Sailor' });
});

test.each([
  ['Add 1', 0, 5, 6], ['Remove 1', 3, 5, 4], ['Remove 1', 3, 0, 0],
])('%s temporary hit point counts from what someone else set in the meantime', async (button, shown, theirs, wanted) => {
  const server = openShared({ hpTemp: shown });
  await screen.findByRole('heading', { level: 1, name: /Aria/ });
  server.someoneElseSaves({ hpTemp: theirs });
  press(new RegExp(`^${button} temporary hit point`));
  await waitFor(() => expect(screen.getByTestId('character-temp-hp-value').textContent).toBe(String(wanted)));
  expect(server.sheet().hpTemp).toBe(wanted);
});

test('a temporary hit point whose answer got lost is given once and not called unsaved', async () => {
  const server = openShared({ hpTemp: 2 });
  await screen.findByRole('heading', { level: 1, name: /Aria/ });
  loseNextAnswer(server);
  press(/^Add 1 temporary hit point/);
  await waitFor(() => expect(screen.getByTestId('character-temp-hp-value').textContent).toBe('3'));
  await idle();
  expect(server.sheet().hpTemp).toBe(3);
  expect(screen.queryByText("Couldn't update temporary hit points.")).toBeNull();
});

test('"Full heal" heals to the maximum that someone else raised in the meantime', async () => {
  const server = openShared({ hpMax: 20, hpCurrent: 9 });
  await screen.findByRole('heading', { level: 1, name: /Aria/ });
  server.someoneElseSaves({ hpMax: 30, hpCurrent: 25 });
  press(/^Full heal/);
  await waitFor(() => expect(server.to('POST', '/characters/7/hp').map(({ body }) => body)).toEqual([{ set: 30 }]));
});

test('a removed entry does not come back when the sheet cannot be loaded after it', async () => {
  const server = openShared({ skills: { Arcana: 'expertise', Stealth: 'proficient' } });
  await screen.findByTestId('character-skills');
  server.routes['GET /characters/7'] = () => refusal(500, { message: 'The server is busy.' });
  press(/^Arcana proficiency/);
  await waitFor(() => expect(server.sheet().skills).toEqual({ Stealth: 'proficient' }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: /^Medicine proficiency/ }).disabled).toBe(false));
  press(/^Medicine proficiency/);
  await waitFor(() => expect(server.sheet().skills).toHaveProperty('Medicine'));
  expect(server.sheet().skills).toEqual({ Stealth: 'proficient', Medicine: 'proficient' });
});

test.each([['a save', /^Medicine proficiency/, 'PATCH /characters/7'], ['a rest', /^Long Rest/i, 'POST /characters/7/rest']])(
  'going to another character during %s shows that one', async (_what, button, route) => {
    const server = openShared();
    await screen.findByRole('heading', { level: 1, name: /Aria/ });
    server.routes['GET /characters/8'] = () => ({ ...aria, id: 8, name: 'Borin' });
    let answer!: () => void;
    const waiting = new Promise<void>((resolve) => { answer = resolve; });
    server.routes[route] = async (request) => { await waiting; return server.patch({ ...request, body: request.body ?? {} }); };
    press(button);
    fireEvent.click(screen.getByRole('link', { name: 'Go to Borin' }));
    await screen.findByRole('heading', { level: 1, name: /Borin/ });
    answer();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/Borin/);
  },
);

test.each([
  ['a skill of Pathfinder 2e', 'pf2e', /^Medicine: /, 4, { skills: { Medicine: 'legendary' } }],
  ['a save of Pathfinder 2e', 'pf2e', /^Will: /, 3, { saveRanks: { WIS: 'legendary' } }],
  ['a skill of D&D 5e', 'dnd5e', /^Medicine proficiency/, 2, { skills: { Medicine: 'expertise' } }],
  ['a save of D&D 5e', 'dnd5e', /^WIS save proficiency/, 3, { saveProficiencies: ['WIS'] }],
] as const)('quick presses on %s all count and keep the focus', async (_what, game, name, presses, wanted) => {
  const server = openShared({}, game);
  await screen.findByTestId('character-skills');
  screen.getByRole('button', { name }).focus();
  for (let i = 0; i < presses; i++) {
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(name);
    fireEvent.click(document.activeElement!);
    expect((document.activeElement as HTMLButtonElement).disabled).toBe(false);
  }
  const seen = document.activeElement!.getAttribute('aria-label');
  await waitFor(() => expect(server.sheet()).toMatchObject(wanted));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(server.sheet()).toMatchObject(wanted);
  expect(document.activeElement!.getAttribute('aria-label')).toBe(seen);
});

test('presses on two entries, one right after the other, are both saved', async () => {
  const server = openShared();
  await screen.findByTestId('character-skills');
  press(/^Arcana proficiency/);
  press(/^Medicine proficiency/);
  await waitFor(() => expect(server.sheet().skills).toEqual({ Arcana: 'proficient', Medicine: 'proficient' }));
});

test('a rank that could not be saved goes back to the one that is saved', async () => {
  const server = openShared({ skills: { Medicine: 'expert' } }, 'pf2e');
  await screen.findByTestId('character-skills');
  server.routes['PATCH /characters/7'] = () => refusal(500, { message: 'The server is busy.' });
  press(/^Medicine: expert/);
  expect(screen.getByRole('button', { name: /^Medicine: master/ })).toBeTruthy();
  expect(await screen.findByText('The server is busy.')).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Medicine: expert/ })).toBeTruthy();
});

test('an action that someone else changed is not saved over, and the typed text stays', async () => {
  const server = openShared({ actions: [strike('Bow')] });
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Bow' }));
  server.someoneElseSaves({ actions: [{ ...strike('Bow'), damage: '1d8' }] });
  fireEvent.change(screen.getByLabelText(/^Action name/), { target: { value: 'Longbow' } });
  press('Save');
  expect(await screen.findByText(/^Someone else has just changed or removed this action/)).toBeTruthy();
  expect(server.sheet().actions).toEqual([{ ...strike('Bow'), damage: '1d8' }]);
  expect(screen.getByLabelText<HTMLInputElement>(/^Action name/).value).toBe('Longbow');
});

test('a story that someone else changed is shown beside the own text before it is saved', async () => {
  const server = openShared({ notes: 'Born by the sea.' });
  fireEvent.click((await screen.findAllByText('✎ Edit'))[0]);
  server.someoneElseSaves({ notes: 'Born in the hills.', hpCurrent: 3 });
  // The story is on the tab that is not open.
  const form = within(screen.getByTestId('character-story-edit'));
  const box = form.getByRole<HTMLTextAreaElement>('textbox', { hidden: true });
  fireEvent.change(box, { target: { value: 'Born at sea.' } });
  fireEvent.click(form.getByRole('button', { name: 'Save', hidden: true }));
  expect(await screen.findByText('Someone saved a newer version')).toBeTruthy();
  expect(server.sheet().notes).toBe('Born in the hills.');
  expect(box.value).toBe('Born at sea.');
  fireEvent.click(form.getByRole('button', { name: 'Save', hidden: true }));
  await waitFor(() => expect(server.sheet().notes).toBe('Born at sea.'));
});

const typeName = (name: string) => fireEvent.change(screen.getByLabelText(/^Action name/), { target: { value: name } });
const startCurse = () => { press('+ Add'); typeName('Curse'); };
const startLongbow = () => { press('Edit Bow'); typeName('Longbow'); };

test.each<[string, string[], () => void, string, () => void, string[]]>([
  ['adding', ['Bow'], startCurse, 'Add action', () => {}, ['Bow', 'Curse']],
  ['adding, with another name the second time', ['Bow'], startCurse, 'Add action', () => typeName('Hex'), ['Bow', 'Hex']],
  ['adding one that is there already', ['Curse'], startCurse, 'Add action', () => {}, ['Curse', 'Curse']],
  ['changing', ['Axe', 'Bow'], startLongbow, 'Save', () => {}, ['Axe', 'Longbow']],
  ['changing, with another name the second time', ['Bow', 'Axe'], startLongbow, 'Save', () => typeName('Warbow'), ['Warbow', 'Axe']],
  ['changing one of two that are the same', ['Bow', 'Bow'], startLongbow, 'Save', () => {}, ['Longbow', 'Bow']],
  ['removing', ['Bow', 'Axe'], () => {}, 'Remove Bow', () => {}, ['Axe']],
  ['removing one of two that are the same', ['Bow', 'Bow'], () => {}, 'Remove Bow', () => {}, ['Bow']],
])('an action: %s again after the answer got lost does it once', async (_what, before, start, button, between, wanted) => {
  const server = openShared({ actions: before.map(strike) });
  await screen.findByRole('heading', { level: 1, name: /Aria/ });
  start();
  const offline = () => { throw new TypeError('Failed to fetch'); };
  const online = { ...server.routes };
  server.routes['PATCH /characters/7'] = (request) => { server.patch(request); server.routes['GET /characters/7'] = offline; return offline(); };
  press(button);
  const failed = /^Couldn't (add|save|remove) the action\.$/;
  expect(await screen.findByText(failed)).toBeTruthy();
  expect(server.to('PATCH', '/characters/7')).toHaveLength(1);
  Object.assign(server.routes, online);
  between();
  press(button);
  await waitFor(() => expect(screen.queryByText(failed)).toBeNull());
  await waitFor(() => expect(screen.getAllByRole('button', { name: /^Edit (?!sheet)/ }).map((b) => b.getAttribute('aria-label'))).toEqual(wanted.map((name) => `Edit ${name}`)));
  expect(server.sheet().actions.map(({ name }) => name)).toEqual(wanted);
  expect(screen.queryByText(/^Someone else/)).toBeNull();
});

test('after a lost answer the sheet shows what the server has', async () => {
  const server = openShared({ actions: [strike('Bow'), strike('Axe')] });
  await screen.findByRole('heading', { level: 1, name: /Aria/ });
  server.routes['PATCH /characters/7'] = (request) => { server.patch(request); throw new TypeError('Failed to fetch'); };
  press('Remove Bow');
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove Bow' })).toBeNull());
  expect(screen.getByRole('button', { name: 'Remove Axe' })).toBeTruthy();
});

test('the browser asks before it closes the page while presses still wait to be saved', async () => {
  const server = openShared();
  await screen.findByTestId('character-skills');
  const asks = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  expect(asks()).toBe(false);
  press(/^Arcana proficiency/);
  press(/^Medicine proficiency/);
  expect(asks()).toBe(true);
  await waitFor(() => expect(server.sheet().skills).toEqual({ Arcana: 'proficient', Medicine: 'proficient' }));
  await waitFor(() => expect(asks()).toBe(false));
});

test('text kept from an earlier visit brings back only what one had typed', async () => {
  openShared({ hpMax: 24, level: 3 });
  fireEvent.click(await screen.findByRole('button', { name: '✎ Edit sheet' }));
  fireEvent.change(screen.getByLabelText(/^Species/), { target: { value: 'Elf' } });
  cleanup();
  const server = openShared({ hpMax: 40, level: 5, stats: { ...aria.stats, STR: 18 }, updatedAt: '2026-01-02T00:00:00.000Z' });
  fireEvent.click(await screen.findByRole('button', { name: '✎ Edit sheet' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Restore draft' }));
  expect(screen.getByLabelText<HTMLInputElement>(/^Species/).value).toBe('Elf');
  saveSheet();
  await waitFor(() => expect(savedSheets(server)).toEqual([{ species: 'Elf', expectedUpdatedAt: '2026-01-02T00:00:00.000Z' }]));
});

test.each([
  ['another character', async () => { await goToBorin(); }],
  ['the party', async () => { fireEvent.click(screen.getByRole('link', { name: 'Go to the party' })); await screen.findByText('The party'); }],
  ['the party and back', () => goToListAndBack()],
])('a save that fails after one went to %s is told there, with the name of the character', async (_where, away) => {
  const server = openShared();
  await screen.findByRole('heading', { level: 1, name: /Aria/ });
  server.routes['GET /characters/8'] = () => ({ ...aria, id: 8, name: 'Borin' });
  let answer!: () => void;
  const waiting = new Promise<void>((resolve) => { answer = resolve; });
  server.routes['PATCH /characters/7'] = async () => { await waiting; return refusal(500, { message: 'The server is busy.' }); };
  press(/^Medicine proficiency/);
  await away();
  expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  answer();
  expect(await screen.findByText("Check Aria's sheet. Something went wrong there: The server is busy.")).toBeTruthy();
  // Not on the sheet that is open by now, as if it were about that one.
  expect(screen.queryByText('The server is busy.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByText(/Something went wrong there/)).toBeNull();
});

test('a story that someone else changed is reported also after one has left the page', async () => {
  const server = openShared({ notes: 'Born by the sea.' });
  fireEvent.click((await screen.findAllByText('✎ Edit'))[0]);
  server.someoneElseSaves({ notes: 'Born in the hills.' });
  const form = within(screen.getByTestId('character-story-edit'));
  fireEvent.change(form.getByRole('textbox', { hidden: true }), { target: { value: 'Born at sea.' } });
  fireEvent.click(form.getByRole('button', { name: 'Save', hidden: true }));
  fireEvent.click(screen.getByRole('link', { name: 'Go to the party' }));
  expect(await screen.findByText("Check Aria's sheet. Something went wrong there: Couldn't save the story.")).toBeTruthy();
});

test.each<[string, Partial<Character>, Partial<Character>, Partial<Character>]>([
  ['both armor classes that the DM set', {}, { kac: 14, eac: 13 }, { species: 'Elf', ac: null, kac: 14, eac: 13 }],
  ['the KAC that the DM set on an old sheet', { ac: 12 }, { kac: 18 }, { species: 'Elf', ac: 12, kac: 18 }],
  ['the KAC of an old sheet, which gets its own field', { ac: 12 }, { ac: 13 }, { species: 'Elf', ac: 13, kac: 13 }],
])('Starfinder: the form of the sheet keeps %s', async (_what, start, theirs, wanted) => {
  const server = openShared(start, 'starfinder-1e');
  fireEvent.click(await screen.findByRole('button', { name: '✎ Edit sheet' }));
  server.someoneElseSaves(theirs);
  fireEvent.change(screen.getByLabelText(/^Species/), { target: { value: 'Elf' } });
  saveSheet();
  await waitFor(() => expect(screen.queryByTestId('character-sheet-edit')).toBeNull());
  expect(server.sheet()).toMatchObject(wanted);
});

/** Stores the next save, and keeps its answer back until `answer` is called. */
function holdNextAnswer(server: ReturnType<typeof openShared>) {
  let answer!: () => void;
  const waiting = new Promise<void>((resolve) => { answer = resolve; });
  server.routes['PATCH /characters/7'] = async (request) => {
    server.routes['PATCH /characters/7'] = server.patch;
    const saved = server.patch(request);
    await waiting;
    return saved;
  };
  server.routes['GET /characters/8'] = () => ({ ...aria, id: 8, name: 'Borin' });
  return answer;
}
const goToBorin = async () => {
  fireEvent.click(screen.getByRole('link', { name: 'Go to Borin' }));
  await screen.findByRole('heading', { level: 1, name: /Borin/ });
};
const goToAria = async () => {
  fireEvent.click(screen.getByRole('link', { name: 'Go to Aria' }));
  await screen.findByRole('heading', { level: 1, name: /Aria/ });
};
const goToListAndBack = async () => {
  fireEvent.click(screen.getByRole('link', { name: 'Go to the party' }));
  await screen.findByText('The party');
  await goToAria();
};
const idle = () => waitFor(() => expect(hasInFlightActions()).toBe(false));

test.each([
  ['another character', async () => { await goToBorin(); await goToAria(); }],
  ['the party', goToListAndBack],
])('after going to %s and back during a slow save, newer presses win', async (_where, away) => {
  const server = openShared({}, 'pf2e');
  await screen.findByTestId('character-skills');
  const answer = holdNextAnswer(server);
  press(/^Medicine: /);
  press(/^Arcana: /);
  await away();
  for (let i = 0; i < 3; i++) press(/^Arcana: /);
  expect(screen.getByRole('button', { name: /^Arcana: master/ })).toBeTruthy();
  answer();
  await idle();
  expect(server.sheet().skills).toEqual({ Medicine: 'trained', Arcana: 'master' });
  expect(screen.getByRole('button', { name: /^Arcana: master/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Medicine: trained/ })).toBeTruthy();
});

test('a late answer from an earlier visit hides nothing that was saved since', async () => {
  const server = openShared();
  await screen.findByTestId('character-skills');
  const answer = holdNextAnswer(server);
  press(/^Medicine proficiency/);
  await goToBorin();
  await goToAria();
  press(/^Arcana proficiency/);
  press('+ Add');
  typeName('Curse');
  press('Add action');
  await new Promise((resolve) => setTimeout(resolve, 50));
  answer();
  await waitFor(() => expect(server.sheet().actions).toHaveLength(1));
  await idle();
  expect(server.sheet().skills).toEqual({ Medicine: 'proficient', Arcana: 'proficient' });
  expect(await screen.findByRole('button', { name: 'Edit Curse' })).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Arcana proficiency, proficient/ })).toBeTruthy();
});

test('a sheet loaded before a save does not hide it, and still brings what only a load has', async () => {
  const server = openShared();
  await screen.findByTestId('character-skills');
  const answer = holdNextAnswer(server);
  const old = { ...server.sheet(), referencedInSessions: [{ id: 3, number: 4, title: 'The old mill' }] };
  press(/^Medicine proficiency/);
  await goToBorin();
  let load!: () => void;
  const loading = new Promise<void>((resolve) => { load = resolve; });
  server.routes['GET /characters/7'] = async () => { await loading; return old; };
  fireEvent.click(screen.getByRole('link', { name: 'Go to Aria' }));
  answer();
  await screen.findByRole('button', { name: /^Medicine proficiency, proficient/ });
  load();
  expect(await screen.findByText(/The old mill/)).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Medicine proficiency, proficient/ })).toBeTruthy();
});

test('a save of the form that ends later does not close the form of another character', async () => {
  const server = openShared();
  fireEvent.click(await screen.findByRole('button', { name: '✎ Edit sheet' }));
  const answer = holdNextAnswer(server);
  fireEvent.change(screen.getByLabelText(/^Species/), { target: { value: 'Elf' } });
  saveSheet();
  fireEvent.click(screen.getByRole('link', { name: 'Go to Borin' }));
  fireEvent.click(await screen.findByRole('button', { name: /discard/i }));
  await screen.findByRole('heading', { level: 1, name: /Borin/ });
  fireEvent.click(screen.getByRole('button', { name: '✎ Edit sheet' }));
  fireEvent.change(screen.getByLabelText(/^Species/), { target: { value: 'Dwarf' } });
  answer();
  await idle();
  expect(screen.getByLabelText<HTMLInputElement>(/^Species/).value).toBe('Dwarf');
});

/** The server stores the next save, but its answer never arrives. */
function loseNextAnswer(server: ReturnType<typeof openShared>) {
  server.routes['PATCH /characters/7'] = (request) => {
    server.routes['PATCH /characters/7'] = server.patch;
    server.patch(request);
    throw new TypeError('Failed to fetch');
  };
}

test.each<[string, string, Partial<Character>, () => void, Partial<Character>, RegExp]>([
  ['the rank of a skill', 'pf2e', {}, () => press(/^Medicine: /), { skills: { Medicine: 'trained' } }, /^Medicine: trained/],
  ['the rank of a save', 'pf2e', {}, () => press(/^Will: /), { saveRanks: { WIS: 'expert' } }, /^Will: expert/],
  ['a skill taken off the sheet', 'dnd5e', { skills: { Arcana: 'expertise' } }, () => press(/^Arcana proficiency/), { skills: {} }, /^Arcana proficiency, not proficient/],
])('%s that is saved is not called unsaved when the answer got lost', async (_what, game, start, tap, wanted, name) => {
  const server = openShared(start, game);
  await screen.findByTestId('character-skills');
  loseNextAnswer(server);
  tap();
  await idle();
  expect(server.sheet()).toMatchObject(wanted);
  expect(await screen.findByRole('button', { name })).toBeTruthy();
  expect(screen.queryByText(/^Couldn't update/)).toBeNull();
});

test('a rank that did not reach the server is called unsaved, and pressing again saves it once', async () => {
  const server = openShared({}, 'pf2e');
  await screen.findByTestId('character-skills');
  server.routes['PATCH /characters/7'] = () => { throw new TypeError('Failed to fetch'); };
  press(/^Medicine: /);
  expect(await screen.findByText("Couldn't update skills.")).toBeTruthy();
  server.routes['PATCH /characters/7'] = server.patch;
  press(/^Medicine: untrained/);
  await waitFor(() => expect(server.sheet().skills).toEqual({ Medicine: 'trained' }));
  await waitFor(() => expect(screen.queryByText("Couldn't update skills.")).toBeNull());
});

test('the form of the sheet that is saved closes when the answer got lost', async () => {
  const server = openShared({ species: 'Human' });
  fireEvent.click(await screen.findByRole('button', { name: '✎ Edit sheet' }));
  fireEvent.change(screen.getByLabelText(/^Species/), { target: { value: 'Elf ' } });
  fireEvent.change(within(screen.getByTestId('character-sheet-edit')).getByLabelText(/^WIS/), { target: { value: '14' } });
  loseNextAnswer(server);
  saveSheet();
  await waitFor(() => expect(screen.queryByTestId('character-sheet-edit')).toBeNull());
  expect(server.sheet()).toMatchObject({ species: 'Elf', stats: { WIS: 14 } });
  expect(screen.getByText('Elf')).toBeTruthy();
  expect(screen.queryByText("Couldn't save the sheet.")).toBeNull();
});

test('a value typed back after the connection broke is saved', async () => {
  const server = openShared({ species: 'Human' });
  fireEvent.click(await screen.findByRole('button', { name: '✎ Edit sheet' }));
  const type = (species: string) => fireEvent.change(screen.getByLabelText(/^Species/), { target: { value: species } });
  type('Elf');
  loseNextAnswer(server);
  const online = server.routes['GET /characters/7'];
  server.routes['GET /characters/7'] = () => { throw new TypeError('Failed to fetch'); };
  saveSheet();
  expect(await screen.findByText("Couldn't save the sheet.")).toBeTruthy();
  expect(server.sheet().species).toBe('Elf');
  server.routes['GET /characters/7'] = online;
  type('Human');
  saveSheet();
  await waitFor(() => expect(screen.queryByTestId('character-sheet-edit')).toBeNull());
  expect(server.sheet().species).toBe('Human');
});
