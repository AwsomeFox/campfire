/**
 * A long name is cut on screen, so the full name must be there for the mouse and for screen
 * readers; a long description must be shortened before it reaches the page.
 */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Route, Routes } from 'react-router-dom';
import { Character, DiceRoll, Faction, Location, Npc, PartyCharacter, Quest, TrashedEntity } from '@campfire/schema';
import '../../src/i18n';
import { ConfirmDialog } from '../../src/components/ConfirmDialog';
import { RollResultBanner } from '../../src/components/RollResultBanner';
import PartyPage from '../../src/features/characters/PartyPage';
import FactionListPage from '../../src/features/factions/FactionListPage';
import LocationListPage from '../../src/features/locations/LocationListPage';
import NpcListPage from '../../src/features/npcs/NpcListPage';
import QuestListPage from '../../src/features/quests/QuestListPage';
import TrashPage from '../../src/features/trash/TrashPage';
import { CARD_EXCERPT_MAX } from '../../src/lib/cardExcerpt';
import { AsMember, campaign, installBrowserStubs, renderInApp, stubServer } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const LONG = 'Prinzessin Wilhelmina Franziska von Hohenzollern-Sigmaringen Beschützerin des Alten Waldreichs';
const saved = { campaignId: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
const named = { id: 5, name: LONG, ...saved };

function open(page: ReactElement, list: string, items: unknown[]) {
  stubServer({
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1': () => campaign(),
    [`GET /campaigns/1/${list}`]: () => items,
    'GET /campaigns/1/characters/roster': () => items.map((item) => PartyCharacter.parse({ hpCurrent: 5, hpMax: 5, ...(item as object) })),
    'GET /campaigns/1/quests/changes': () => ({ since: null, quests: [] }),
  });
  return renderInApp(
    <AsMember role="dm"><Routes><Route path="/c/:campaignId/list" element={page} /></Routes></AsMember>,
    '/c/1/list',
  );
}

test.each<[string, ReactElement, string, unknown, string]>([
  ['the party', <PartyPage />, 'characters', Character.parse(named), LONG],
  ['the NPCs', <NpcListPage />, 'npcs', Npc.parse(named), `NPC: ${LONG}`],
  ['the places', <LocationListPage />, 'locations', Location.parse(named), `Location: ${LONG}`],
  ['the factions', <FactionListPage />, 'factions', Faction.parse(named), `Faction: ${LONG}`],
  ['the trash', <TrashPage />, 'trash', TrashedEntity.parse({ type: 'npc', id: 5, name: LONG, deletedAt: saved.updatedAt }), LONG],
])('%s: the full name', async (_list, page, list, item, spoken) => {
  open(page, list, [item]);
  const name = await screen.findByTitle(LONG);
  expect(name.getAttribute('aria-label')).toBe(spoken);
  // This class unfolds the name on hover, focus and touch (e2e/tests/long-translated-name-reveal.unit.spec.ts).
  expect(name.classList.contains('cf-name-reveal')).toBe(true);
});

test('the full name is there too when one gives experience points', async () => {
  open(<PartyPage />, 'characters', [Character.parse(named)]);
  await screen.findByTitle(LONG);
  fireEvent.click(screen.getByRole('button', { name: /Award XP/ }));
  await waitFor(() => expect(screen.getAllByTitle(LONG)).toHaveLength(2));
});

test('what a roll was for is there in full', () => {
  const roll = DiceRoll.parse({ id: 1, campaignId: 1, rollerUserId: '1', expr: '1d20', rolls: [12], total: 12, label: LONG, createdAt: saved.createdAt });
  render(<RollResultBanner roll={roll} onDismiss={() => {}} />);
  expect(screen.getByTitle(LONG).getAttribute('aria-label')).toBe(LONG);
});

test('a question shows the full name in its title', () => {
  render(<ConfirmDialog title={LONG} body="" confirmLabel="Yes" onConfirm={() => {}} onCancel={() => {}} />);
  expect(screen.getByRole('dialog', { name: LONG }).querySelector('.dialog-title')?.classList.contains('truncate')).toBe(false);
});

test.each<[string, ReactElement, string, unknown]>([
  ['quests', <QuestListPage />, 'quests', { ...Quest.parse({ id: 5, title: 'Ring', body: 'tale '.repeat(9_000), ...saved }), objectiveProgress: { completed: 0, total: 0 }, nextObjective: null }],
  ['NPCs', <NpcListPage />, 'npcs', Npc.parse({ ...named, body: 'tale '.repeat(9_000) })],
  ['places without a kind', <LocationListPage />, 'locations', Location.parse({ ...named, body: 'tale '.repeat(9_000) })],
])('the list of %s shows the start of a long description, not all of it', async (_list, page, list, item) => {
  const { container } = open(page, list, [item]);
  const preview = await screen.findByText(/^tale tale .*…$/);
  expect(preview.textContent!.length).toBeLessThanOrEqual(CARD_EXCERPT_MAX + 1);
  // This class shows two lines of it, on a touch screen too.
  expect(preview.classList.contains('cf-card-excerpt')).toBe(true);
  expect(container.innerHTML.match(/tale/g)!.length).toBeLessThan(200);
});
