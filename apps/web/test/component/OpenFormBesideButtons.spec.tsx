/** A DM has an edit form open, somebody else saves the same page, and a button beside the form brings the newest version. */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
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
