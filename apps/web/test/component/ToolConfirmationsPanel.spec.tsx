/** What the DM sees and can answer for a change that may already have happened (issue #2292). */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AiDmToolConfirmation } from '@campfire/schema';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '../../src/i18n';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../src/lib/api', async (original) => ({
  ...(await original<typeof import('../../src/lib/api')>()),
  api: { get: mocks.get, post: mocks.post },
}));

import { AnnounceProvider } from '../../src/components/Announcer';
import { ToolConfirmationsPanel } from '../../src/features/ai-dm/ToolConfirmationsPanel';

const waiting: AiDmToolConfirmation = {
  id: 'confirm-1', tool: 'end_encounter', args: { encounterId: 3 }, toolCallId: 'call_0', profile: 'live', policy: 'confirm',
  requestedAt: '2026-01-01T00:00:00.000Z', actor: 'ai-dm-seat:7', triggeredBy: 'u1', turnNumber: 2,
};

function show(entries: AiDmToolConfirmation[]) {
  mocks.get.mockResolvedValue(entries);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AnnounceProvider><ToolConfirmationsPanel campaignId={7} isDm /></AnnounceProvider>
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

  test('says so when the approved change failed, also when nothing else waits', async () => {
    mocks.post.mockImplementation(async () => {
      mocks.get.mockResolvedValue([]);
      return { confirmation: null, result: { isError: true, text: '{}' } };
    });
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull());
    expect(screen.getByText(/That change failed/)).toBeTruthy();
    expect(screen.queryByText('Action approved.')).toBeNull();
  });
});
