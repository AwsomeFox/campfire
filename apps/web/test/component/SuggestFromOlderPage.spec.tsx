/** A player opens "Suggest an edit", the DM saves meanwhile, and the player sends the whole form. */
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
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

/** Opens the form as a player. `save` is what somebody else saves meanwhile; `send` sends the form, which is refused, and loads the latest. */
async function openForm(kind: string, page: ReactElement, param: string, old: object) {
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
  const send = () => fireEvent.click(screen.getByRole('button', { name: 'Suggest to the DM' }));
  return {
    save: (changed: object) => (stored = { ...stored, ...changed, updatedAt: LATER }),
    sendAndReload: async () => {
      send();
      expect(await screen.findByText(/changed since you opened it.*copy your text first/i)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /Reload latest/ }));
      await waitFor(() => expect(screen.queryByText(/changed since you opened it/)).toBeNull());
    },
    sendAgain: async () => {
      send();
      await waitFor(() => expect(server.to('PATCH', `/${kind}/5`)).toHaveLength(2));
      expect(await screen.findByText(/waiting for approval|sent to the DM/i)).toBeTruthy();
      return server.to('PATCH', `/${kind}/5`)[1].body;
    },
  };
}

test.each(PAGES)('%s: the page says so, and the newer values are in the next try', async (kind, page, param, old, changed) => {
  const form = await openForm(kind, page, param, old);
  form.save({ ...changed, body: 'New text' });
  await form.sendAndReload();
  await screen.findByDisplayValue('New text');
  expect(await form.sendAgain()).toMatchObject({ ...changed, body: 'New text', expectedUpdatedAt: LATER });
});

test.each(PAGES)('%s: what the player wrote stays when the DM changed something else', async (kind, page, param, old, changed) => {
  const form = await openForm(kind, page, param, old);
  const called = kind === 'quests' ? 'title' : 'name';
  const typed = { [called]: 'A better name', body: 'A long text that the player wrote.' };
  fireEvent.change(screen.getByDisplayValue((old as Record<string, string>)[called]), { target: { value: typed[called] } });
  fireEvent.change(screen.getByDisplayValue('Old text'), { target: { value: typed.body } });
  form.save(changed);
  await form.sendAndReload();
  expect(await form.sendAgain()).toMatchObject({ ...changed, ...typed, expectedUpdatedAt: LATER });
});

type Values = Record<string, string | number | null>;
/** Every field of the form, by its label: where it is sent, and what it holds in versions 0 to 3. Version 0 is what the form opened with. */
const FIELDS: Record<string, Array<[RegExp, string, Array<string | number | null>]>> = {
  quests: [
    [/^Title/, 'title', ['Bell', 'A', 'B', 'C']],
    [/^Body/, 'body', ['Old text', 'Text A', 'Text B', 'Text C']],
    [/^Reward/, 'reward', ['', '1 GP', '2 GP', '3 GP']],
    [/^Giver/, 'giverNpcId', [null, 11, 12, 13]],
    [/^Parent quest/, 'parentId', [11, 12, null, 13]],
  ],
  npcs: [
    [/^Name/, 'name', ['Tom', 'A', 'B', 'C']],
    [/^Role/, 'role', ['', 'Smith', 'Cook', 'Guard']],
    [/^Disposition/, 'disposition', ['neutral', 'friendly', 'hostile', 'wary']],
    [/^Location/, 'locationId', [null, 11, 12, 13]],
    [/^Faction/, 'factionId', [11, null, 12, 13]],
    [/^Description/, 'body', ['Old text', 'Text A', 'Text B', 'Text C']],
    [/secret/i, 'dmSecret', ['Old secret', 'Secret A', 'Secret B', 'Secret C']],
  ],
  locations: [
    [/^Name/, 'name', ['Ford', 'A', 'B', 'C']],
    [/^Kind/, 'kind', ['', 'river', 'lake', 'sea']],
    [/^Parent location/, 'parentId', [null, 11, 12, 13]],
    [/^Description/, 'body', ['Old text', 'Text A', 'Text B', 'Text C']],
    [/secret/i, 'dmSecret', ['Old secret', 'Secret A', 'Secret B', 'Secret C']],
  ],
};
const EVERY = PAGES.flatMap(([kind, page, param, old]) => (['player', 'dm'] as const).map((role) => ({ kind, page, param, old, role })));

test.each(EVERY)('$kind as $role: each field keeps what was typed, and takes over what was not, also while the page loads', async ({ kind, page, param, old, role }) => {
  const isDm = role === 'dm';
  const fields = FIELDS[kind].filter(([, key]) => isDm || key !== 'dmSecret');
  const all = (version: number): Values => Object.fromEntries(fields.map(([, key, values]) => [key, values[version]]));
  const others = [11, 12, 13].map((id) => ({ ...old, id, name: `No. ${id}`, title: `No. ${id}`, parentId: null, status: 'explored' }));
  let stored: Record<string, unknown> = { ...old, ...all(0), updatedAt: 'v0' };
  let arrived = Promise.resolve();
  const lists = Object.fromEntries(['quests', 'npcs', 'locations', 'factions'].map((list) => [`GET /campaigns/1/${list}`, () => (list === kind ? [stored, ...others] : others)]));
  const server = serve({
    'GET /campaigns': () => [Campaign.parse({ id: 1, name: 'Table', status: 'active', createdAt: AT, updatedAt: AT })],
    ...lists,
    [`GET /${kind}/5`]: async () => {
      await arrived;
      return stored;
    },
    [`PATCH /${kind}/5`]: ({ body }) =>
      (body as { expectedUpdatedAt?: string }).expectedUpdatedAt === stored.updatedAt ? (isDm ? { ...stored, ...(body as object) } : { proposal: { id: 1 } }) : refuse(409),
  });
  renderAs(role, <CampaignProvider><CampaignAccessProvider campaignId={1}><Routes><Route path={`/c/:campaignId/${kind}/:${param}`} element={page} /></Routes></CampaignAccessProvider></CampaignProvider>, `/c/1/${kind}/5`);
  fireEvent.click(await screen.findByRole('button', { name: isDm ? /^✎ Edit/ : /Suggest an edit/ }));
  await waitFor(() => expect(screen.getAllByRole('option', { name: /No\. 13/ }).length).toBeGreaterThan(0));
  const texts = ['body', 'dmSecret'];
  const field = (label: RegExp, key: string) => screen.getByLabelText<HTMLInputElement>(label, { selector: texts.includes(key) ? 'textarea' : 'input, select' });
  const type = (values: Values) => {
    for (const [label, key] of fields) {
      if (key in values) fireEvent.change(field(label, key), { target: { value: String(values[key] ?? '') } });
    }
  };
  const send = () => fireEvent.click(screen.getByRole('button', { name: isDm ? 'Save' : 'Suggest to the DM' }));
  /** Somebody else has saved `theirs`. The form is refused, and `typed` is typed before the newer page is there. */
  const reload = async (version: string, theirs: Values, typed: Values) => {
    stored = { ...stored, ...theirs, updatedAt: version };
    send();
    const again = await screen.findByRole('button', { name: /Reload latest/ });
    let arrive = () => {};
    arrived = new Promise((resolve) => (arrive = resolve));
    fireEvent.click(again);
    type(typed);
    arrive();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  };
  const holds = (values: Values) => waitFor(() => {
    for (const [label, key] of fields) {
      expect([key, field(label, key).value]).toEqual([key, String(values[key] ?? '')]);
    }
  });

  // Nothing typed, and all changed by somebody else.
  await reload('v1', all(1), {});
  await holds(all(1));
  // All typed while it loads, and nothing changed by somebody else.
  await reload('v2', {}, all(2));
  await holds(all(2));
  // Both: only the long texts take the newer ones. A second reload keeps the rest.
  const both = Object.fromEntries(fields.map(([, key, values]) => [key, values[texts.includes(key) ? 3 : 2]]));
  await reload('v3', all(3), {});
  await holds(both);
  await reload('v4', {}, {});
  await holds(both);
  // Typed back to what it was when the form was opened.
  type(all(0));
  await reload('v5', {}, {});
  await holds(all(0));
  const before = server.to('PATCH', `/${kind}/5`).length;
  send();
  await waitFor(() => expect(server.to('PATCH', `/${kind}/5`)).toHaveLength(before + 1));
  expect(server.to('PATCH', `/${kind}/5`).at(-1)!.body).toMatchObject({ ...all(0), expectedUpdatedAt: 'v5' });
});
