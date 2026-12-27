/** Whoever opens a form on the timeline can type at once: the title has the focus, and nothing takes it away later. */
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '../../src/i18n';
import TimelinePage from '../../src/features/timeline/TimelinePage';
import { AT, renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

vi.mock('../../src/app/CampaignAccessContext', () => {
  const access = () => ({ isDm: true, canDmWrite: true });
  return { useCampaignAccess: access, useCampaignAccessFor: access };
});

const event = { id: 7, campaignId: 1, title: 'The Sundering', inWorldDate: '', era: '', sortIndex: 0, body: '', dmSecret: '', hidden: false, createdAt: AT, updatedAt: AT };
const nextFrame = () => act(() => new Promise<void>((done) => { requestAnimationFrame(() => done()); }));

beforeEach(async () => {
  installBrowserStubs();
  serve({
    'GET /campaigns/1/timeline': () => ({ items: [event], total: 1, hasMore: false, nextCursor: null }),
    'GET /campaigns/1/timeline/calendar': () => ({ campaignId: 1, currentDate: 'Year 1', note: '', createdAt: AT, updatedAt: AT }),
  });
  renderAs('dm', <Routes><Route path="/c/:campaignId/timeline" element={<TimelinePage />} /></Routes>, '/c/1/timeline');
  await screen.findByText('The Sundering');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test.each([
  ['the form of an event', () => screen.getAllByRole('button', { name: 'Edit' }).at(-1)!],
  ['the form of a new event', () => screen.getByRole('button', { name: /New event/ })],
])('%s has the focus on its title from the start', async (_form, opener) => {
  fireEvent.click(opener());
  expect(document.activeElement).toBe(screen.getByLabelText('Title'));
  // Somebody who moves on quickly stays where they went.
  screen.getByLabelText('In-world date').focus();
  await nextFrame();
  expect(document.activeElement).toBe(screen.getByLabelText('In-world date'));
});
