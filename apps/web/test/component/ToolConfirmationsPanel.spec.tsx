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
import { ApiError } from '../../src/lib/api';
import { invalidateAiDmToolConfirmations } from '../../src/lib/query';
import { ToolConfirmationsPanel, type ConfirmationFailure } from '../../src/features/ai-dm/ToolConfirmationsPanel';

const waiting: AiDmToolConfirmation = {
  id: 'confirm-1', tool: 'end_encounter', args: { encounterId: 3 }, toolCallId: 'call_0', profile: 'live', policy: 'confirm',
  requestedAt: '2026-01-01T00:00:00.000Z', actor: 'ai-dm-seat:7', triggeredBy: 'u1', turnNumber: 2,
};

/** As a page does: it stays, and holds the message, while the DM goes from one campaign to another. */
function Panel() {
  const [failures, setFailures] = useState<ConfirmationFailure[]>([]);
  const [campaignId, setCampaignId] = useState(7);
  return (
    <>
      <button type="button" onClick={() => setCampaignId(8)}>Other campaign</button>
      <textarea aria-label="Message" />
      <ToolConfirmationsPanel campaignId={campaignId} isDm failures={failures} onFailures={setFailures} />
    </>
  );
}

let client: QueryClient;
/** Another DM answered, so the live signal makes the page read the list again. */
async function listBecomes(entries: AiDmToolConfirmation[]) {
  mocks.get.mockResolvedValue(entries);
  await act(async () => invalidateAiDmToolConfirmations(client, 7));
}

function show(entries: AiDmToolConfirmation[]) {
  mocks.get.mockResolvedValue(entries);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AnnounceProvider><Panel /></AnnounceProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.get.mockReset();
  mocks.post.mockReset();
  // jsdom has none.
  Element.prototype.scrollIntoView = vi.fn();
});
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

  test('a failure keeps the place of its change, and stays when the DM answers the next one (#2292)', async () => {
    const entries = ['end_encounter', 'award_xp', 'begin_encounter'].map((tool, i) => (
      { ...waiting, id: `confirm-${i}`, tool, args: {}, requestedAt: `2026-01-01T00:00:0${i}.000Z` }
    ));
    let left = entries;
    mocks.post.mockImplementation(async (_: string, { confirmationId }: { confirmationId: string }) => {
      left = left.filter((entry) => entry.id !== confirmationId);
      mocks.get.mockResolvedValue(left);
      return { confirmation: null, result: { isError: confirmationId !== 'confirm-2', text: '{}' } };
    });
    show(entries);
    const items = () => within(screen.getByTestId('ai-tool-confirmations')).getAllByRole('listitem').map((li) => li.textContent);
    const answer = async (row: number) => {
      const before = left.length;
      fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[row]);
      await waitFor(() => expect(screen.queryAllByTestId('ai-tool-confirmation-row')).toHaveLength(before - 1));
    };
    await screen.findAllByRole('button', { name: 'Approve' });

    await answer(1);
    expect(items()[1]).toMatch(/That change failed.*Award XP/);
    await answer(1); // this one works
    expect(items()).toHaveLength(2);
    expect(items()[1]).toMatch(/That change failed.*Award XP/);
    await answer(0);
    expect(items()[0]).toMatch(/That change failed.*End the encounter/);
    expect(items()[1]).toMatch(/That change failed.*Award XP/);
  });

  test('an answer that got no reply never says to try a change again that will not run again (#2292)', async () => {
    mocks.post.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({ confirmation: null });
    show([waiting]);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    // As after a restart: the entry comes back as one that was cut off.
    mocks.get.mockResolvedValue([{ ...waiting, mayHaveHappened: true }]);
    fireEvent.click(approve);
    await screen.findByText(/may already have happened.*will not run again/);
    expect(screen.queryByTestId('error-note')).toBeNull();
    expect(document.body.textContent).not.toMatch(/try again/i);
    mocks.get.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByTestId('ai-tool-confirmations')).toBeNull());
  });

  test('when another DM dismisses that entry first, what is left says to check the game (#2292)', async () => {
    mocks.post.mockRejectedValue(new TypeError('Failed to fetch'));
    show([waiting]);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    mocks.get.mockResolvedValue([]);
    fireEvent.click(approve);
    await waitFor(() => expect(screen.queryByTestId('ai-tool-confirmation-row')).toBeNull());
    expect(screen.getByTestId('error-note').textContent).toMatch(/may or may not have gone through.*Check the game/);
  });

  test('a change that ended in a server error is not called failed, also when it has left the list (#2309)', async () => {
    const uncertain = { ...waiting, mayHaveHappened: true };
    mocks.post.mockImplementation(async () => {
      mocks.get.mockResolvedValue([uncertain]);
      return { confirmation: uncertain, result: { isError: true, text: '{}' } };
    });
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await screen.findByRole('button', { name: 'Dismiss' });
    expect(screen.getAllByText(/may already have happened/)).toHaveLength(1);
    // Another DM dismisses it, or the AI is switched off.
    await listBecomes([]);
    await waitFor(() => expect(screen.queryByTestId('ai-tool-confirmation-row')).toBeNull());
    expect(screen.getByTestId('error-note').textContent).toMatch(/may already have happened.*End the encounter/);
    expect(screen.queryByText(/That change failed/)).toBeNull();
  });

  test('a refusal goes away with its change when another DM answers that, and does not scroll (#2292)', async () => {
    mocks.post.mockRejectedValue(new ApiError(409, 'Nothing was changed: the fight is over. Reject it.', [], 'conflict'));
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect((await screen.findByTestId('error-note')).textContent).toMatch(/Nothing was changed.*End the encounter/);
    screen.getByRole('textbox', { name: 'Message' }).focus();
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    await listBecomes([]);
    await waitFor(() => expect(screen.queryByTestId('error-note')).toBeNull());
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  test('a failure whose change leaves later does not scroll while the DM types (#2292)', async () => {
    mocks.post.mockRejectedValue(new TypeError('Failed to fetch'));
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await screen.findByTestId('error-note');
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    screen.getByRole('textbox', { name: 'Message' }).focus();
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    await listBecomes([]);
    await waitFor(() => expect(screen.queryByTestId('ai-tool-confirmation-row')).toBeNull());
    expect(screen.getByTestId('error-note').textContent).toMatch(/may or may not have gone through/);
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  test('that somebody has answered it already stays to be read (#2292)', async () => {
    mocks.post.mockRejectedValue(new ApiError(400, 'Somebody may have answered it already.', [], 'bad_request'));
    show([waiting]);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    mocks.get.mockResolvedValue([]);
    fireEvent.click(approve);
    await waitFor(() => expect(screen.queryByTestId('ai-tool-confirmation-row')).toBeNull());
    expect(screen.getByTestId('error-note').textContent).toMatch(/Somebody may have answered it already/);
  });

  test('dismissing a change that may have happened says when that failed (#2292)', async () => {
    mocks.post.mockRejectedValue(new ApiError(503, 'Nothing was changed: your answer could not be saved. Try again.', [], 'service_unavailable'));
    show([{ ...waiting, mayHaveHappened: true }]);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    expect((await screen.findByTestId('error-note')).textContent).toMatch(/your answer could not be saved/);
    expect(screen.getByText(/may already have happened/)).toBeTruthy();
  });

  test.each([
    ['a proxy', 502, 'Bad Gateway', undefined],
    ['a proxy', 503, 'Service Unavailable', undefined],
    ['a crash', 500, 'Internal server error', 'internal_error'],
  ])('an answer from %s (%i) says that the change may have gone through (#2292)', async (_from, status, text, code) => {
    mocks.post.mockRejectedValue(new ApiError(status, text, [], code));
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    const note = await screen.findByTestId('error-note');
    expect(note.textContent).toMatch(/may or may not have gone through.*Check the game/);
    expect(note.textContent).not.toContain(text);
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
