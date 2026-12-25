/** What the DM sees and can answer for a change that may already have happened (issue #2292). */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AiDmToolConfirmation } from '@campfire/schema';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '../../src/i18n';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../src/lib/api', async (original) => ({
  ...(await original<typeof import('../../src/lib/api')>()),
  api: { get: mocks.get, post: mocks.post },
}));

import { AnnounceProvider } from '../../src/components/Announcer';
import { ToolConfirmationsPanel, type ConfirmationFailure } from '../../src/features/ai-dm/ToolConfirmationsPanel';

const waiting: AiDmToolConfirmation = {
  id: 'confirm-1', tool: 'end_encounter', args: { encounterId: 3 }, toolCallId: 'call_0', profile: 'live', policy: 'confirm',
  requestedAt: '2026-01-01T00:00:00.000Z', actor: 'ai-dm-seat:7', triggeredBy: 'u1', turnNumber: 2,
};

/** As a page does: it stays, and holds the message, while the DM goes from one campaign to another. */
function Panel() {
  const [failure, setFailure] = useState<ConfirmationFailure | null>(null);
  const [campaignId, setCampaignId] = useState(7);
  return (
    <>
      <button type="button" onClick={() => setCampaignId(8)}>Other campaign</button>
      <ToolConfirmationsPanel campaignId={campaignId} isDm failure={failure} onFailure={setFailure} />
    </>
  );
}

function show(entries: AiDmToolConfirmation[]) {
  mocks.get.mockResolvedValue(entries);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AnnounceProvider><Panel /></AnnounceProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => { mocks.get.mockReset(); mocks.post.mockReset(); });
afterEach(() => cleanup());

describe('changes that wait for the DM', () => {
  test('one that may have happened says so and can only be dismissed', async () => {
    mocks.post.mockResolvedValue({ confirmation: null });
    show([{ ...waiting, mayHaveHappened: true }]);
    await screen.findByText(/may already have happened/);
    expect(screen.queryByText(/Nothing has been applied yet/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.stringContaining('/ai-dm/tool-confirmation'), {
      action: 'reject', confirmationId: 'confirm-1',
    }));
  });

  test.each([
    ['nothing else waits', []],
    ['another one waits', [{ ...waiting, id: 'confirm-2', tool: 'begin_encounter' }]],
  ])('names the approved change that failed until the DM closes the message, when %s', async (_, left) => {
    mocks.post.mockImplementation(async () => {
      mocks.get.mockResolvedValue(left);
      return { confirmation: null, result: { isError: true, text: '{}' } };
    });
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    const note = await screen.findByTestId('error-note');
    await waitFor(() => expect(screen.queryByText('End the encounter')).toBeNull());
    expect(screen.queryAllByTestId('ai-tool-confirmation-row')).toHaveLength(left.length);
    expect(note.textContent).toMatch(/That change failed.*End the encounter/);
    expect(screen.queryByText('Action approved.')).toBeNull();
    fireEvent.click(within(note).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/That change failed/)).toBeNull();
    expect(screen.queryAllByTestId('ai-tool-confirmation-row')).toHaveLength(left.length);
  });

  test('a late failure does not show in the campaign that the DM opened meanwhile (#2303)', async () => {
    let fail = (_: Error) => {};
    mocks.post.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Other campaign' }));
    await act(async () => fail(new Error('refused')));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Approve' }).disabled).toBe(false));
    expect(screen.queryByTestId('error-note')).toBeNull();
  });
});
