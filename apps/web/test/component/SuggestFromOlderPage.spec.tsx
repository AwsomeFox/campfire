/** A player opens "Suggest an edit", the DM saves meanwhile, and the player sends the whole form. */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Campaign, Location, Npc, Quest } from '@campfire/schema';
import '../../src/i18n';
import { CampaignAccessProvider } from '../../src/app/CampaignAccessContext';
import { CampaignProvider } from '../../src/app/CampaignContext';
import LocationPage from '../../src/features/locations/LocationPage';
import NpcPage from '../../src/features/npcs/NpcPage';
import QuestPage from '../../src/features/quests/QuestPage';
import { AT, refuse, renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

vi.mock('../../src/components/NotesRail', () => ({ NotesRail: () => null }));
vi.mock('../../src/components/RevisionHistoryPanel', () => ({ RevisionHistoryPanel: () => null }));
vi.mock('../../src/features/comments/EntityDiscussion', () => ({ EntityDiscussion: () => null }));

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const LATER = '2026-01-02T00:00:00.000Z';
const own = { id: 5, campaignId: 1, createdAt: AT, updatedAt: AT, body: 'Old text' };
const PAGES: Array<[string, ReactElement, string, object, object]> = [
  ['quests', <QuestPage />, 'questId', { ...Quest.parse({ ...own, title: 'Bell' }), objectives: [] }, { reward: '50 GP' }],
  ['npcs', <NpcPage />, 'npcId', Npc.parse({ ...own, name: 'Tom' }), { role: 'Smith' }],
  ['locations', <LocationPage />, 'locationId', Location.parse({ ...own, name: 'Ford', status: 'explored' }), { kind: 'river' }],
];

test.each(PAGES)('%s: the page says so, and the newer values are in the next try', async (kind, page, param, old, changed) => {
  let stored: Record<string, unknown> = { ...old };
  const server = serve({
    'GET /campaigns': () => [Campaign.parse({ id: 1, name: 'Table', status: 'active', createdAt: AT, updatedAt: AT })],
    [`GET /campaigns/1/${kind}`]: () => [stored],
    [`GET /${kind}/5`]: () => stored,
    [`PATCH /${kind}/5`]: ({ body }) =>
      (body as { expectedUpdatedAt?: string }).expectedUpdatedAt === stored.updatedAt ? { proposal: { id: 1 } } : refuse(409),
  });
  renderAs('player', <CampaignProvider><CampaignAccessProvider campaignId={1}><Routes><Route path={`/c/:campaignId/${kind}/:${param}`} element={page} /></Routes></CampaignAccessProvider></CampaignProvider>, `/c/1/${kind}/5`);
  fireEvent.click(await screen.findByRole('button', { name: /Suggest an edit/ }));
  stored = { ...stored, ...changed, body: 'New text', updatedAt: LATER };
  const send = () => fireEvent.click(screen.getByRole('button', { name: 'Suggest to the DM' }));
  send();
  expect(await screen.findByText(/changed since you opened it/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Reload latest/ }));
  await waitFor(() => expect(screen.queryByText(/changed since you opened it/)).toBeNull());
  await screen.findByDisplayValue('New text');
  send();
  await waitFor(() => expect(server.to('PATCH', `/${kind}/5`)).toHaveLength(2));
  expect(server.to('PATCH', `/${kind}/5`)[1].body).toMatchObject({ ...changed, body: 'New text', expectedUpdatedAt: LATER });
  expect(await screen.findByText(/waiting for approval|sent to the DM/i)).toBeTruthy();
});
