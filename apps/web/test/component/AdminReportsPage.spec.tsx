/** A server admin finds waiting reports, opens one with a written reason, and settles it. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ModerationIncidentExport, ModerationReport } from '@campfire/schema';
import '../../src/i18n';
import { ApiError } from '../../src/lib/api';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get, post } };
});
vi.mock('../../src/app/auth', () => ({ useAuth: () => ({ isAdmin: true, me: null }) }));

import AdminReportsPage from '../../src/features/admin/AdminReportsPage';
import { ReportDialog } from '../../src/features/moderation/ReportDialog';

const now = '2026-12-24T10:00:00.000Z';
const waiting: ModerationReport = {
  id: 7, campaignId: 3, campaignName: 'Emberfall', targetType: 'comment', targetId: 11,
  reporterUserId: '4', reporterName: 'Pia', subjectUserId: '2', subjectName: 'Dorn',
  reason: 'harassment', details: 'It keeps happening.', status: 'escalated', resolution: null, resolutionNote: '',
  evidenceId: 9, evidenceIntegrity: 'intact', quarantined: false, escalatedAt: now, escalationReason: '',
  adminReviewAvailable: true, acknowledgedAt: null, resolvedAt: null, createdAt: now, updatedAt: now,
};
const incident: ModerationIncidentExport = {
  report: waiting,
  evidence: {
    id: 9, campaignId: 3, targetType: 'comment', targetId: 11, reason: 'report', source: 'server_capture',
    authorUserId: '2', authorName: 'Dorn', recipientUserId: null, anchorEntityType: 'session', anchorEntityId: 1,
    revisionAt: now, content: 'The unkind words', context: {}, contentHash: 'x', integrity: 'intact',
    redactedAt: null, redactedBy: null, redactionReason: '', expiresAt: null, capturedAt: now,
  },
  additionalEvidence: [], timeline: [], exportedAt: now, exportedBy: '1',
};

beforeEach(() => {
  get.mockReset().mockResolvedValue({ items: [waiting], total: 1, hasMore: false, nextCursor: null, limit: 25 });
  post.mockReset();
});
afterEach(cleanup);

/** A click that also moves focus, as a real one does, so focus return can be checked. */
function press(button: HTMLElement) {
  button.focus();
  fireEvent.click(button);
}

test('shows what was said only after a written reason, then settles the report', async () => {
  render(<MemoryRouter><AdminReportsPage /></MemoryRouter>);

  expect(await screen.findByRole('heading', { name: /Harassment · Emberfall/ })).toBeTruthy();
  // The reporter's own words count as content: not on the list either.
  expect(screen.queryByText('It keeps happening.')).toBeNull();
  expect(post).not.toHaveBeenCalled();

  press(screen.getByRole('button', { name: 'Open report' }));
  const ask = screen.getByRole('dialog');
  const confirm = within(ask).getByRole('button', { name: 'Open report' });
  fireEvent.change(within(ask).getByRole('textbox'), { target: { value: 'too short' } });
  expect(confirm.hasAttribute('disabled')).toBe(true);
  fireEvent.change(within(ask).getByRole('textbox'), { target: { value: 'too short, a player asked' } });
  post.mockResolvedValueOnce(incident);
  press(confirm);

  expect(await screen.findByText('The unkind words')).toBeTruthy();
  expect(screen.getByText('It keeps happening.')).toBeTruthy();
  expect(post).toHaveBeenLastCalledWith(
    expect.stringMatching(/\/admin\/moderation\/reports\/7\/break-glass$/),
    { justification: 'too short, a player asked' },
  );
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close report' }));

  press(screen.getByRole('button', { name: 'Settle report' }));
  expect(screen.getByRole('dialog').textContent?.match(/\(optional\)/g)).toHaveLength(1);
  post.mockResolvedValueOnce({ ...waiting, status: 'resolved' });
  press(within(screen.getByRole('dialog')).getByRole('button', { name: 'Resolve' }));
  expect(await screen.findByText('No reports are waiting')).toBeTruthy();
  expect(post).toHaveBeenLastCalledWith(
    expect.stringMatching(/\/admin\/moderation\/reports\/7\/resolve$/),
    { action: 'resolve', resolution: 'upheld', note: '' },
  );
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 })));
});

test('says so and shows the current list when another admin has settled the report', async () => {
  render(<MemoryRouter><AdminReportsPage /></MemoryRouter>);
  press(await screen.findByRole('button', { name: 'Open report' }));
  fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), { target: { value: 'a player asked for help' } });
  post.mockResolvedValueOnce(incident);
  press(within(screen.getByRole('dialog')).getByRole('button', { name: 'Open report' }));
  press(await screen.findByRole('button', { name: 'Settle report' }));

  get.mockResolvedValue({ items: [], total: 0, hasMore: false, nextCursor: null, limit: 25 });
  post.mockRejectedValueOnce(new ApiError(409, 'server text', [], 'REPORT_ALREADY_SETTLED'));
  press(within(screen.getByRole('dialog')).getByRole('button', { name: 'Resolve' }));

  expect(await screen.findByText('No reports are waiting')).toBeTruthy();
  expect(await screen.findByText(/already been settled/)).toBeTruthy();
  expect(screen.queryByText('The unkind words')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 })));
});

test('the form says once that the details are optional', () => {
  render(<ReportDialog campaignId={3} targetType="comment" targetId={11} onClose={() => undefined} />);
  expect(screen.getByRole('dialog').textContent?.match(/\(optional\)/g)).toHaveLength(1);
});

test.each([
  ['open', true, /your DM's moderation queue/],
  ['escalated', true, /went to the server administrators.*follow it under My reports\./],
  ['escalated', false, /right now there is none/],
] as const)('tells the reporter who will see a report that is %s (admin available: %s)', async (status, available, text) => {
  post.mockResolvedValueOnce({ ...waiting, status, adminReviewAvailable: available });
  render(<ReportDialog campaignId={3} targetType="comment" targetId={11} onClose={() => undefined} />);
  press(screen.getByRole('button', { name: 'Send report' }));
  expect((await screen.findByRole('dialog', { name: 'Report sent' })).textContent).toMatch(text);
});
