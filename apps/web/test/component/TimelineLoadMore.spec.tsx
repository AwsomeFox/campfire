/** The World timeline shows 50 events and a button for more. What is shown stays shown, in order. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { TimelineEvent, TimelineListPage } from '@campfire/schema';
import '../../src/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get } };
});
vi.mock('../../src/app/CampaignAccessContext', () => ({ useCampaignAccess: () => ({ isDm: false, canDmWrite: false }) }));

import TimelinePage from '../../src/features/timeline/TimelinePage';

const now = '2026-12-24T10:00:00.000Z';
const event = (id: number): TimelineEvent => ({
  id, campaignId: 3, title: `Event ${id}`, inWorldDate: '', era: '', sortIndex: id * 10, body: '', dmSecret: '', hidden: false,
  createdAt: now, updatedAt: now,
} as TimelineEvent);
let events: TimelineEvent[];

/** Answers as the server does: at most 200 events, after the last one of the page before. */
function answer(url: string): unknown {
  if (url.endsWith('/calendar')) return { campaignId: 3, currentDate: '', note: '', updatedAt: now };
  const params = new URL(url, 'http://localhost').searchParams;
  const rest = events.filter((e) => e.sortIndex > Number(params.get('cursor') ?? 0));
  const items = rest.slice(0, Math.min(200, Number(params.get('limit'))));
  const hasMore = rest.length > items.length;
  return { items, total: events.length, hasMore, nextCursor: hasMore ? String(items.at(-1)!.sortIndex) : null } as TimelineListPage;
}

const titles = () => screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent).filter((text) => text?.startsWith('Event'));
const titlesUpTo = (last: number) => Array.from({ length: last }, (_, i) => `Event ${i + 1}`);
const loadMore = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Load more' });
const comeBackToTheWindow = () => fireEvent(document, new Event('visibilitychange'));

beforeEach(async () => {
  events = Array.from({ length: 260 }, (_, i) => event(i + 1));
  get.mockReset().mockImplementation((url: string) => Promise.resolve(answer(url)));
  render(
    <MemoryRouter initialEntries={['/c/3/timeline']}>
      <Routes><Route path="/c/:campaignId/timeline" element={<TimelinePage />} /></Routes>
    </MemoryRouter>,
  );
  await screen.findByText('Event 1');
});
afterEach(cleanup);

test('the keyboard goes on with the first of the new events', async () => {
  loadMore().focus();
  fireEvent.click(loadMore());
  await screen.findByText('Event 100');
  expect(titles()).toEqual(titlesUpTo(100));
  expect(document.activeElement?.textContent).toContain('Event 51');
});

test('focus stays where the reader has put it in the meantime', async () => {
  loadMore().focus();
  fireEvent.click(loadMore());
  const elsewhere = document.querySelector<HTMLElement>('li')!;
  elsewhere.focus();
  await screen.findByText('Event 100');
  expect(document.activeElement).toBe(elsewhere);
});

test('the events that were loaded are still there after a reload, also more than one request can bring', async () => {
  for (const last of [100, 150, 200, 250]) {
    fireEvent.click(loadMore());
    await screen.findByText(`Event ${last}`);
  }
  events[0] = { ...events[0], body: 'Changed meanwhile' };
  comeBackToTheWindow();
  await screen.findByText('Changed meanwhile');
  expect(titles().slice(0, 250)).toEqual(titlesUpTo(250));
  expect(new Set(titles()).size).toBe(titles().length);
});

test('"Load more" works again after a reload that came in between', async () => {
  let late!: () => void;
  get.mockImplementationOnce((url: string) => new Promise((resolve) => { late = () => resolve(answer(url)); }));
  fireEvent.click(loadMore());
  comeBackToTheWindow();
  await waitFor(() => expect(loadMore().getAttribute('aria-disabled')).toBeNull());
  late();
  fireEvent.click(loadMore());
  await screen.findByText('Event 100');
  expect(titles()).toEqual(titlesUpTo(100));
});
