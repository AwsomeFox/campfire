/** A suggestion can still be changed by who sent it. The DM approves only the version on the page. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '../../src/i18n';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get, post } };
});
vi.mock('../../src/app/CampaignAccessContext', () => ({ useCampaignAccess: () => ({ role: 'dm', isDm: true, canDmWrite: true }) }));

const events = vi.hoisted(() => ({ handlers: null as null | { onEvent: (event: { type: string }) => void } }));
vi.mock('../../src/lib/useCampaignEvents', () => ({ useCampaignEvents: (_: unknown, handlers: typeof events.handlers) => { events.handlers = handlers; } }));

import { ApiError } from '../../src/lib/api';
import ProposalsPage from '../../src/features/proposals/ProposalsPage';

const read = '2026-12-01T10:00:00.000Z';
const changed = '2026-12-01T10:05:00.000Z';
const version = (title: string, updatedAt: string) => ({
  id: 1, campaignId: 7, entityType: 'quest', entityId: null, action: 'create', payload: { title }, snapshot: null, status: 'pending',
  proposer: 'Script', proposerUserId: '4', note: '', createdAt: read, updatedAt, generationProvenance: null,
});
let pending: unknown[];

beforeEach(async () => {
  pending = [version('Find the cat', read)];
  get.mockImplementation(async (url: string) => (url.endsWith('status=pending') ? pending : []));
  render(
    <MemoryRouter initialEntries={['/c/7/proposals']}>
      <Routes><Route path="/c/:campaignId/proposals" element={<ProposalsPage />} /></Routes>
    </MemoryRouter>,
  );
  await screen.findByText(/→ Find the cat/);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

test('says so and shows the new version, which can then be approved', async () => {
  pending = [version('Everybody dies', changed)];
  post.mockRejectedValueOnce(new ApiError(409, 'server text', [], 'PROPOSAL_CHANGED')).mockResolvedValue({});
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  await screen.findByText(/→ Everybody dies/);
  expect((await screen.findByRole('alert')).textContent).toContain('This suggestion was changed after you read it');
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  await waitFor(() => expect(post.mock.calls).toEqual([
    ['/api/v1/proposals/1/approve', { expectedUpdatedAt: read }],
    ['/api/v1/proposals/1/approve', { expectedUpdatedAt: changed }],
  ]));
});

test('approving several names the version of each', async () => {
  post.mockResolvedValue({ results: [{ id: 1, ok: true }] });
  fireEvent.click(screen.getByLabelText('Select all (1)'));
  fireEvent.click(screen.getByRole('button', { name: 'Approve 1' }));
  fireEvent.click(screen.getAllByRole('button', { name: /Approve/ }).at(-1)!);
  await waitFor(() => expect(post).toHaveBeenCalledWith('/api/v1/proposals/batch/approve', { ids: [1], expectedUpdatedAt: { 1: read } }));
});

test('follows an answer given on the AI table, and leaves a message on the page alone (#2484)', async () => {
  post.mockRejectedValueOnce(new ApiError(409, 'server text', [], 'STALE_PROPOSAL_TARGET'));
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  expect((await screen.findByRole('alert')).textContent).toContain('What this suggestion is about has changed since it was made');
  pending = [];
  await act(async () => events.handlers!.onEvent({ type: 'state' }));
  await waitFor(() => expect(screen.queryByText(/→ Find the cat/)).toBeNull());
  expect(screen.getByRole('alert').textContent).toContain('has changed since it was made');
});
