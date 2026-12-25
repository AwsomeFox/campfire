/**
 * Showing something hidden to the players asks first, lists what they will see, and can be taken
 * back. (NPCs: e2e/tests/entity-reveal-safety.spec.ts, in a real browser.)
 */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Route, Routes } from 'react-router-dom';
import { Faction, Location, Quest } from '@campfire/schema';
import '../../src/i18n';
import FactionPage from '../../src/features/factions/FactionPage';
import LocationPage from '../../src/features/locations/LocationPage';
import QuestPage from '../../src/features/quests/QuestPage';
import { AsMember, campaign, installBrowserStubs, renderInApp, stubServer, type SentRequest } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const saved = { campaignId: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
const quest = { ...Quest.parse({ id: 5, title: 'The lost ring', body: 'It lies in the well.', hidden: true, ...saved }), objectives: [] };
const faction = { ...Faction.parse({ id: 5, name: 'The Ash Hand', body: 'They burn mills.', hidden: true, ...saved }), members: [], referencedInSessions: [] };
const place = Location.parse({ id: 5, name: 'The old mill', body: 'Somebody lives here.', status: 'unexplored', ...saved });

test.each<[string, ReactElement, string, string, object, object, object]>([
  ['quest', <QuestPage />, '/c/1/quests/5', 'PATCH /quests/5', quest, { hidden: false }, { hidden: true }],
  ['faction', <FactionPage />, '/c/1/factions/5', 'PATCH /factions/5', faction, { hidden: false }, { hidden: true }],
  ['location', <LocationPage />, '/c/1/locations/5', 'POST /locations/5/discover', place, { status: 'explored' }, { status: 'unexplored' }],
])('a hidden %s', async (kind, page, path, write, hidden, shown, hiddenAgain) => {
  const entity = 'title' in hidden ? hidden.title : (hidden as { name: string }).name;
  const { sent } = stubServer({
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1': () => campaign(),
    'GET /campaigns/1/notes': () => ({ items: [], nextCursor: null }),
    [`GET /${kind}s/5`]: () => hidden,
    [write]: ({ body }: SentRequest) => ({ ...hidden, ...(body as object) }),
  });
  const writes = () => sent.filter(({ method }) => method !== 'GET').map(({ method, path: to, body }) => [`${method} ${to}`, body]);
  renderInApp(
    <AsMember role="dm">
      <Routes><Route path={`/c/:campaignId/${kind}s/:${kind}Id`} element={page} /></Routes>
    </AsMember>,
    path,
  );

  fireEvent.click(within(await screen.findByRole('group', { name: 'Player visibility' })).getByRole('button', { name: 'Reveal to players' }));
  const dialog = within(screen.getByRole('dialog', { name: `Reveal ${kind} to players?` }));
  expect(dialog.getByText('Audience: all campaign members (players and viewers).')).toBeTruthy();
  expect(dialog.getByText(/cannot retract what players already observed/)).toBeTruthy();
  const preview = dialog.getByTestId('entity-reveal-preview').textContent;
  expect(preview).toContain(entity);
  expect(preview).toContain((hidden as { body: string }).body);
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  expect(writes()).toEqual([]);

  fireEvent.click(screen.getByRole('button', { name: 'Reveal to players' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reveal to players' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
  expect(await screen.findByRole('button', { name: 'Reveal to players' })).toBeTruthy();
  await waitFor(() => expect(writes()).toEqual([[write, expect.objectContaining(shown)], [write, expect.objectContaining(hiddenAgain)]]));
});
