/** A DM who reported another DM follows that report here, without the tools for handling it. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import type { ModerationReport } from '@campfire/schema';
import '../../src/i18n';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get, post } };
});
vi.mock('../../src/app/auth', () => ({ useAuth: () => ({ me: { user: { id: 4 } } }) }));
vi.mock('../../src/app/CampaignAccessContext', () => ({ useCampaignAccess: () => ({ isDm: true }) }));

import ModerationQueuePage from '../../src/features/moderation/ModerationQueuePage';
import { ReportDialog } from '../../src/features/moderation/ReportDialog';

const now = '2026-12-24T10:00:00.000Z';
const mine: ModerationReport = {
  id: 7, campaignId: 3, targetType: 'comment', targetId: 11,
  reporterUserId: '4', reporterName: 'Cora', subjectUserId: '2', subjectName: 'Dorn',
  reason: 'harassment', details: '', status: 'resolved', resolution: 'upheld', resolutionNote: '',
  evidenceId: 9, evidenceIntegrity: 'intact', quarantined: false, escalatedAt: now, escalationReason: '',
  adminReviewAvailable: true, acknowledgedAt: null, resolvedAt: now, createdAt: now, updatedAt: now,
};

afterEach(cleanup);

/** Opens the page. Requests whose address ends with one of `down` fail until it is taken out. */
function open(down: string[] = []) {
  get.mockImplementation((url: string) => {
    if (down.some((end) => url.endsWith(end))) return Promise.reject(new Error('no answer'));
    return Promise.resolve(url.endsWith('/mutes')
      ? [{ id: 5, campaignId: 3, userId: '6', userName: 'Pip', reason: '', expiresAt: null, createdBy: '4', createdAt: now }]
      : { items: [mine], total: 1, hasMore: false, nextCursor: null, limit: 25 });
  });
  render(
    <MemoryRouter initialEntries={['/c/3/moderation']}>
      <Routes><Route path="/c/:campaignId/moderation" element={<ModerationQueuePage />} /></Routes>
    </MemoryRouter>,
  );
}

test('shows the outcome and does not offer the evidence, which only the server admins may open', async () => {
  open();
  expect((await screen.findByRole('row', { name: /Comment #11/ })).textContent).toMatch(/Resolved.*Upheld/);
  expect(screen.queryByRole('button')).toBeNull();
});

test('with nothing loaded there is one error, and its Retry also brings the muted members', async () => {
  const down = ['/reports', '/mutes'];
  open(down);
  await screen.findByRole('alert');
  await waitFor(() => expect(screen.queryByText(/Muted members|Nobody is muted/)).toBeNull());
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  down.length = 0;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('Pip');
  await screen.findByRole('row', { name: /Comment #11/ });
  expect(screen.queryByRole('alert')).toBeNull();
});

test('says so when only the muted members did not load', async () => {
  const down = ['/mutes'];
  open(down);
  expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn't load the muted members\./);
  await screen.findByRole('row', { name: /Comment #11/ });
  expect(screen.queryByText('Nobody is muted')).toBeNull();
  down.length = 0;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('Pip');
  expect(screen.queryByRole('alert')).toBeNull();
});

test('names the page as the DM sees it in the menu', async () => {
  post.mockResolvedValueOnce({ ...mine, status: 'escalated', resolution: null, resolvedAt: null });
  render(<ReportDialog campaignId={3} targetType="comment" targetId={11} onClose={() => undefined} />);
  fireEvent.click(screen.getByRole('button', { name: 'Send report' }));
  expect((await screen.findByRole('dialog', { name: 'Report sent' })).textContent).toMatch(/follow it under Moderation\./);
});
