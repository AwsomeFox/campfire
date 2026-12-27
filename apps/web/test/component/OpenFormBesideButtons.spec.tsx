/** A DM has an edit form open, somebody else saves the same page, and a button beside the form brings the newest version. */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Link, Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Campaign, Faction, Location, Npc, Quest } from '@campfire/schema';
import '../../src/i18n';
import { CampaignAccessProvider } from '../../src/app/CampaignAccessContext';
import { CampaignProvider } from '../../src/app/CampaignContext';
import FactionPage from '../../src/features/factions/FactionPage';
import LocationPage from '../../src/features/locations/LocationPage';
import NpcPage from '../../src/features/npcs/NpcPage';
import QuestPage from '../../src/features/quests/QuestPage';
import { AT, refuse, renderAs, serve, type Routes as Answers } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

vi.mock('../../src/components/NotesRail', () => ({ NotesRail: () => null }));
vi.mock('../../src/components/RevisionHistoryPanel', () => ({
  RevisionHistoryPanel: ({ onRestored }: { onRestored: () => void }) => <button onClick={onRestored}>Restored</button>,
}));
vi.mock('../../src/features/comments/EntityDiscussion', () => ({ EntityDiscussion: () => null }));

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const own = { id: 5, campaignId: 1, createdAt: AT, updatedAt: AT, body: 'Old text' };
const objective = (id: number, text: string) => ({ id, questId: 5, text, done: false, sortOrder: id });
type Kind = 'quests' | 'npcs' | 'locations' | 'factions';
const PAGES: Record<Kind, [ReactElement, string, Record<string, unknown>]> = {
  quests: [<QuestPage />, 'questId', { ...Quest.parse({ ...own, title: 'Bell' }), objectives: [objective(1, 'First'), objective(2, 'Second')] }],
  npcs: [<NpcPage />, 'npcId', Npc.parse({ ...own, name: 'Tom' })],
  locations: [<LocationPage />, 'locationId', Location.parse({ ...own, name: 'Ford', status: 'explored' })],
  factions: [<FactionPage />, 'factionId', { ...Faction.parse({ ...own, name: 'Guild' }), members: [] }],
};

/** The page of one entry as its DM sees it, with the form open. Each write on the server makes a new version. */
async function openForm(kind: Kind, answers: Answers = {}) {
  const [page, param, old] = PAGES[kind];
  let stored = { ...old };
  let version = 0;
  const save = (changed: object) => (stored = { ...stored, ...changed, updatedAt: `v${++version}` });
  const server = serve({
    'GET /campaigns': () => [Campaign.parse({ id: 1, name: 'Table', status: 'active', createdAt: AT, updatedAt: AT })],
    [`GET /${kind}/5`]: () => stored,
    [`GET /${kind}/6`]: () => ({ ...old, id: 6, updatedAt: 'other', body: 'Text of number six' }),
    [`PATCH /${kind}/5`]: ({ body }) => {
      const { expectedUpdatedAt, ...changed } = body as { expectedUpdatedAt?: string };
      return expectedUpdatedAt && expectedUpdatedAt !== stored.updatedAt ? refuse(409) : save(changed);
    },
    [`DELETE /${kind}/5`]: () => ({}),
    [`POST /${kind}/5/restore`]: () => save({}),
    'POST /quests/5/status': ({ body }) => save(body as object),
    ...answers,
  });
  renderAs('dm', <CampaignProvider><CampaignAccessProvider campaignId={1}><Link to={`/c/1/${kind}/6`}>Number six</Link><Routes><Route path={`/c/:campaignId/${kind}/:${param}`} element={page} /></Routes></CampaignAccessProvider></CampaignProvider>, `/c/1/${kind}/5`);
  fireEvent.click(await screen.findByRole('button', { name: /^✎ Edit/ }));
  return {
    save,
    stored: () => stored,
    saves: () => server.to('PATCH', `/${kind}/5`).filter(({ body }) => 'body' in (body as object)),
    type: (from: string, to: string) => fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } }),
    press: (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name })),
  };
}
type OpenForm = Awaited<ReturnType<typeof openForm>>;

async function changeStatus({ press, stored }: OpenForm) {
  press(/^Quest status/);
  fireEvent.click(await screen.findByRole('option', { name: /Completed/ }));
  await waitFor(() => expect(stored().status).toBe('completed'));
}

async function deleteAndUndo({ press, stored }: OpenForm) {
  const before = stored().updatedAt;
  press(/^Delete( NPC| location| faction)?$/);
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: /^Delete/ }));
  fireEvent.click(await screen.findByRole('button', { name: /^Undo/ }));
  await waitFor(() => expect(stored().updatedAt).not.toBe(before));
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Undo/ })).toBeNull());
}

async function hide({ press, stored }: OpenForm) {
  press(/^Hide/);
  await waitFor(() => expect(stored().hidden).toBe(true));
  await screen.findByRole('button', { name: /^Undo/ });
}

const BESIDE: Array<[Kind, string, (form: OpenForm) => Promise<void>]> = [
  ['quests', 'the status menu', changeStatus],
  ['quests', 'undoing a deletion', deleteAndUndo],
  ['npcs', 'undoing a deletion', deleteAndUndo],
  ['locations', 'undoing a deletion', deleteAndUndo],
  ['factions', 'undoing a deletion', deleteAndUndo],
  ['factions', 'hiding it from players', hide],
];

test.each(BESIDE)('%s: after %s, a save does not overwrite the text of somebody else', async (kind, _what, pressBeside) => {
  const form = await openForm(kind);
  form.type('Old text', 'My text');
  form.save({ body: 'Their text' });
  await pressBeside(form);
  expect(screen.getByDisplayValue('My text')).toBeTruthy();
  form.press('Save');
  expect(await screen.findByText(/changed since you opened it.*copy your text first/i)).toBeTruthy();
  expect(form.stored().body).toBe('Their text');
});

test.each(BESIDE)('%s: after %s, a save goes through when nobody else changed the form', async (kind, _what, pressBeside) => {
  const form = await openForm(kind);
  form.type('Old text', 'My text');
  await pressBeside(form);
  form.press('Save');
  await waitFor(() => expect(form.stored().body).toBe('My text'));
});

test.each<Kind>(['npcs', 'factions'])('%s: the form follows the button that hides the page', async (kind) => {
  const form = await openForm(kind);
  form.type('Old text', 'My text');
  form.press(/^Hide/);
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>(/Hidden from players/).checked).toBe(true));
  form.press('Save');
  await waitFor(() => expect(form.stored()).toMatchObject({ body: 'My text', hidden: true }));
});

test('quests: a failed move of an objective leaves what was typed', async () => {
  const form = await openForm('quests', { 'POST /quests/5/objectives/reorder': () => refuse(500) });
  form.type('Old text', 'My text');
  form.press(/^Move "First" down/);
  await screen.findByText(/Couldn't reorder/);
  await waitFor(() => expect(screen.getByDisplayValue('My text')).toBeTruthy());
});

test('quests: restoring an older version does not throw away what was typed', async () => {
  const form = await openForm('quests');
  form.type('Old text', 'My text');
  form.save({ body: 'An older version' });
  form.press('Restored');
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.getByDisplayValue('My text')).toBeTruthy();
  form.press('Save');
  expect(await screen.findByText(/changed since you opened it/)).toBeTruthy();
  expect(form.stored().body).toBe('An older version');
});

test.each<Kind>(['quests', 'npcs', 'locations', 'factions'])('%s: another entry does not open with the form of the one before', async (kind) => {
  const form = await openForm(kind);
  form.type('Old text', 'My text');
  fireEvent.click(screen.getByText('Number six'));
  expect(await screen.findByText('Text of number six')).toBeTruthy();
  expect(screen.queryByDisplayValue('My text')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
});

test('locations: another place stays on the screen when the answer to "Undo" comes late', async () => {
  let answer = () => {};
  const late = new Promise<void>((resolve) => { answer = resolve; });
  let undone = false;
  const old = PAGES.locations[2];
  const form = await openForm('locations', {
    'GET /locations/5': async () => (undone ? late.then(() => old) : old),
    'POST /locations/5/restore': () => { undone = true; return form.save({}); },
  });
  await deleteAndUndo(form);
  fireEvent.click(screen.getByText('Number six'));
  await screen.findByText('Text of number six');
  answer();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.getByText('Text of number six')).toBeTruthy();
});

test.each<Kind>(['quests', 'npcs', 'locations', 'factions'])('%s: the button on the note about a failed deletion leaves what was typed', async (kind) => {
  const form = await openForm(kind, { [`DELETE /${kind}/5`]: () => refuse(500) });
  form.type('Old text', 'My text');
  form.press(/^Delete( NPC| location| faction)?$/);
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: /^Delete/ }));
  const note = await screen.findByTestId('error-note');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  fireEvent.click(within(note).getByRole('button'));
  await waitFor(() => expect(screen.queryByTestId('error-note')).toBeNull());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.getByDisplayValue('My text')).toBeTruthy();
});

test('factions: "Reload latest" keeps what was typed, and takes over what was not', async () => {
  const form = await openForm('factions');
  fireEvent.change(screen.getByLabelText(/^Goals/), { target: { value: 'My goals' } });
  fireEvent.change(screen.getByLabelText(/^Reputation/), { target: { value: '30' } });
  form.save({ body: 'Their text', kind: 'Thieves' });
  form.press('Save');
  fireEvent.click(await screen.findByRole('button', { name: 'Reload latest' }));
  await screen.findByDisplayValue('Their text');
  form.press('Save');
  await waitFor(() => expect(form.stored()).toMatchObject({ goals: 'My goals', reputation: 30, body: 'Their text', kind: 'Thieves' }));
});

test('factions: of a long text that both changed, "Reload latest" shows the stored one', async () => {
  const form = await openForm('factions');
  fireEvent.change(screen.getByLabelText(/^Goals/), { target: { value: 'My goals' } });
  form.save({ goals: 'Their goals' });
  form.press('Save');
  fireEvent.click(await screen.findByRole('button', { name: 'Reload latest' }));
  expect(await screen.findByDisplayValue('Their goals')).toBeTruthy();
});
