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

/** A list that has just changed takes no answer for a moment. */
const canPress = () => waitFor(() => expect(screen.getAllByRole('button', { name: 'Approve' })[0].getAttribute('aria-disabled')).toBeNull(), { timeout: 2000 });

test('says so and shows the new version, which can then be approved', async () => {
  pending = [version('Everybody dies', changed)];
  post.mockRejectedValueOnce(new ApiError(409, 'server text', [], 'PROPOSAL_CHANGED')).mockResolvedValue({});
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  await screen.findByText(/→ Everybody dies/);
  expect((await screen.findByRole('alert')).textContent).toContain('This suggestion was changed after you read it');
  // The second click of a double click does not approve what has only just come.
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  expect(post).toHaveBeenCalledTimes(1);
  await canPress();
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

test('a version that came by itself does not take the place of the one the DM reads (#2484)', async () => {
  pending = [{ ...version('Feed the cat', read), id: 2 }, version('Everybody dies', changed)];
  await act(async () => events.handlers!.onEvent({ type: 'state' }));
  await screen.findByText(/→ Feed the cat/);
  expect(screen.getByText(/→ Find the cat/)).toBeTruthy();
  await canPress();
  post.mockRejectedValueOnce(new ApiError(409, 'server text', [], 'PROPOSAL_CHANGED'));
  fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[1]);
  await screen.findByText(/→ Everybody dies/);
  expect(post.mock.calls).toEqual([['/api/v1/proposals/1/approve', { expectedUpdatedAt: read }]]);
  expect(screen.getByRole('alert').textContent).toContain('This suggestion was changed after you read it');
});

test('a suggestion that has just taken the place of another one is not approved by a click for that one (#2484)', async () => {
  pending = [{ ...version('Feed the cat', read), id: 2 }, version('Find the cat', read)];
  await act(async () => events.handlers!.onEvent({ type: 'state' }));
  await screen.findByText(/→ Feed the cat/);
  for (const name of ['Approve', 'Reject']) fireEvent.click(screen.getAllByRole('button', { name })[0]);
  expect(post).not.toHaveBeenCalled();
  await canPress();
  post.mockResolvedValue({});
  fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[0]);
  await waitFor(() => expect(post).toHaveBeenCalledWith('/api/v1/proposals/2/approve', { expectedUpdatedAt: read }));
});

test('answering one suggestion does not replace another one that the DM reads (#2484)', async () => {
  pending = [{ ...version('Feed the cat', read), id: 2 }, version('Find the cat', read)];
  await act(async () => events.handlers!.onEvent({ type: 'state' }));
  await screen.findByText(/→ Feed the cat/);
  await canPress();
  pending = [version('Everybody dies', changed)];
  post.mockResolvedValueOnce({}).mockRejectedValueOnce(new ApiError(409, 'server text', [], 'PROPOSAL_CHANGED'));
  fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[0]);
  await waitFor(() => expect(screen.queryByText(/→ Feed the cat/)).toBeNull());
  expect(screen.getByText(/→ Find the cat/)).toBeTruthy();
  await canPress();
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  await screen.findByText(/→ Everybody dies/);
  expect(post).toHaveBeenLastCalledWith('/api/v1/proposals/1/approve', { expectedUpdatedAt: read });
});

test('shows only what approving writes, and names what somebody else changed (#2564)', async () => {
  const snapshot = { name: 'Mira', notes: 'Tall.', skills: { Arcana: 'expert', Stealth: 'trained' }, resistances: ['fire'] };
  const sheet = { ...version('', read), id: 3, entityType: 'character', entityId: 5, action: 'update', snapshot };
  pending = [{ ...sheet, payload: { notes: 'Tall.', skills: { Arcana: 'expert', Stealth: 'expert' }, resistances: [] } }, { ...sheet, id: 4, payload: { notes: 'Tall.' } }];
  await act(async () => events.handlers!.onEvent({ type: 'state' }));
  const row = async (label: string) => (await screen.findByText(label)).parentElement!.textContent;
  expect(await row('skills: Stealth')).toBe('skills: Stealthtrained→ expert');
  expect(await row('resistances: fire')).toBe('resistances: firefire→ —');
  // This may be different by now, and stays as it is.
  expect(screen.queryByText('notes')).toBeNull();
  expect(document.body.textContent).not.toContain('Arcana');
  expect(screen.getByText('This suggestion changes nothing.')).toBeTruthy();

  await canPress();
  const refused = { status: 409, code: 'STALE_PROPOSAL_TARGET', changed: ['skills: Stealth'] };
  post.mockRejectedValueOnce(new ApiError(409, 'server text', [], refused.code, undefined, undefined, undefined, undefined, undefined, refused.changed));
  fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[0]);
  expect((await screen.findByRole('alert')).textContent).toContain('this was changed after the suggestion was made: skills: Stealth.');
  // The same words for several at once, and not those of the server.
  post.mockResolvedValue({ results: [{ id: 3, ok: false, error: 'server text', ...refused }, { id: 4, ok: true }] });
  await canPress();
  fireEvent.click(screen.getByLabelText('Select all (2)'));
  fireEvent.click(screen.getByRole('button', { name: 'Approve 2' }));
  fireEvent.click(screen.getAllByRole('button', { name: /Approve/ }).at(-1)!);
  await waitFor(() => expect(document.body.textContent).toMatch(/1 .*this was changed after the suggestion was made: skills: Stealth\./));
  expect(document.body.textContent).not.toContain('server text');
});

test('says what a suggestion asks to take off that is not on the sheet', async () => {
  cleanup();
  pending = [{
    ...version('', read), entityType: 'character', entityId: 3, action: 'update',
    payload: { skills: { Stealth: 'trained' } }, snapshot: { name: 'Mira', skills: { Stealth: 'trained' } },
    removeNotFound: [{ field: 'skills', name: 'Nope' }],
  }];
  render(
    <MemoryRouter initialEntries={['/c/7/proposals']}>
      <Routes><Route path="/c/:campaignId/proposals" element={<ProposalsPage />} /></Routes>
    </MemoryRouter>,
  );
  expect((await screen.findByText(/not on the sheet/)).textContent).toContain('skills: Nope');
});
