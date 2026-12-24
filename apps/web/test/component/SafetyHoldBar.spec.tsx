/**
 * The "Pause the table" button and the "table is paused" banner (issue #599).
 *
 * The browser spec `pause-table-everywhere.spec.ts` proves they are on every campaign page.
 * This covers what they send and say.
 */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { CampaignEvent, TableSafetyHold } from '@campfire/schema';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { queryKeys } from '../../src/lib/query';
import type { CampaignEventsHandlers } from '../../src/lib/useCampaignEvents';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  access: { isDm: false, writable: true },
  handlers: null as unknown,
}));

vi.mock('../../src/lib/api', async (original) => ({
  ...(await original<typeof import('../../src/lib/api')>()),
  api: { get: mocks.get, post: mocks.post },
}));
vi.mock('../../src/app/CampaignAccessContext', () => ({ useCampaignAccess: () => mocks.access }));
vi.mock('../../src/app/auth', () => ({ useAuth: () => ({ me: { user: { id: 'u1' } }, refresh: vi.fn() }) }));
vi.mock('../../src/lib/useCampaignEvents', () => ({
  useCampaignEvents: (_id: number, handlers: unknown) => { mocks.handlers = handlers; },
}));

import { PauseTableButton, SafetyHoldBar } from '../../src/components/SafetyHoldBar';
import { useMembershipLiveSync } from '../../src/features/auth/useMembershipLiveSync';

function hold(overrides: Partial<TableSafetyHold> = {}): TableSafetyHold {
  return {
    campaignId: 7, active: false, activatedAt: null, activatedByName: null, anonymous: true, activationCount: 0,
    releasedAt: null, releasedByName: null, recovery: null, facilitatorNote: null, updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.get.mockReset().mockResolvedValue(hold());
  mocks.post.mockReset();
  mocks.access = { isDm: false, writable: true };
});
afterEach(() => cleanup());

describe('Pause the table', () => {
  test('one press and one confirmation pause the table, with no name sent', async () => {
    mocks.post.mockImplementation(async () => {
      mocks.get.mockResolvedValue(hold({ active: true }));
      return hold({ active: true });
    });
    render(<><PauseTableButton campaignId={7} iconOnly /><SafetyHoldBar campaignId={7} /></>, { wrapper });

    fireEvent.click(screen.getByRole('button', { name: 'Pause the table' }));
    expect(mocks.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('safety-confirm-submit'));

    const banner = await screen.findByTestId('safety-banner');
    expect(mocks.post).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/campaigns/7/safety/hold'), { anonymous: true });
    expect(banner.textContent).toContain('Someone asked to stop.');
    expect(banner.textContent).toContain('Only a DM can resume play');
    expect(screen.queryByTestId('safety-hold-btn')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('a failed pause says so and keeps the button ready to press again', async () => {
    mocks.post.mockRejectedValue(new Error('offline'));
    render(<PauseTableButton campaignId={7} />, { wrapper });
    fireEvent.click(screen.getByTestId('safety-hold-btn'));
    fireEvent.click(screen.getByTestId('safety-confirm-submit'));
    expect(await screen.findByText(/say it out loud/)).toBeTruthy();
    expect(screen.getByTestId('safety-confirm-submit').hasAttribute('disabled')).toBe(false);
  });

  test('Enter held down from opening the dialog does not confirm it', () => {
    render(<PauseTableButton campaignId={7} />, { wrapper });
    fireEvent.click(screen.getByTestId('safety-hold-btn'));
    const submit = screen.getByTestId('safety-confirm-submit');
    // fireEvent returns false when the key press was stopped; the browser then does not click.
    expect(fireEvent.keyDown(submit, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(submit, { key: 'Enter' })).toBe(true);
  });

  describe('while the server does not answer', () => {
    let answer: { resolve: (value: TableSafetyHold) => void; reject: (reason: Error) => void };
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      mocks.post.mockImplementation(() => new Promise((resolve, reject) => { answer = { resolve, reject }; }));
      render(<><PauseTableButton campaignId={7} /><SafetyHoldBar campaignId={7} /></>, { wrapper });
      fireEvent.click(screen.getByTestId('safety-hold-btn'));
      fireEvent.click(screen.getByTestId('safety-confirm-submit'));
    });
    afterEach(() => { vi.useRealTimers(); });

    test('it says so after 5 seconds, sends nothing twice, and a late pause still shows', async () => {
      const dialog = within(screen.getByRole('dialog'));
      await act(() => vi.advanceTimersByTimeAsync(4_000));
      expect(dialog.queryByRole('alert')).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(dialog.getByRole('alert').textContent).toContain('hasn’t gone through yet, so say it out loud');
      fireEvent.click(dialog.getByTestId('safety-confirm-submit'));
      expect(mocks.post).toHaveBeenCalledTimes(1);

      fireEvent.click(dialog.getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      // The warning stays on the page after the dialog is gone.
      expect(screen.getByTestId('safety-bar').textContent).toContain('say it out loud');

      mocks.get.mockResolvedValue(hold({ active: true }));
      await act(async () => answer.resolve(hold({ active: true })));
      expect(await screen.findByTestId('safety-banner')).toBeTruthy();
    });

    test('a failure after the dialog was closed is shown on the page, until the table is paused', async () => {
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      await act(async () => answer.reject(new Error('timeout')));
      expect((await screen.findByRole('alert')).textContent).toContain('say it out loud and try again');

      // Someone else pauses, and a DM resumes.
      act(() => { client.setQueryData(queryKeys.tableSafety(7), hold({ active: true })); });
      expect(await screen.findByTestId('safety-banner')).toBeTruthy();
      act(() => { client.setQueryData(queryKeys.tableSafety(7), hold()); });
      await waitFor(() => expect(screen.queryByTestId('safety-bar')).toBeNull());
    });
  });

  test('the button is there even when the pause state cannot be read', async () => {
    mocks.get.mockRejectedValue(new Error('down'));
    render(<PauseTableButton campaignId={7} />, { wrapper });
    await waitFor(() => expect(client.getQueryState(queryKeys.tableSafety(7))?.status).toBe('error'));
    expect(screen.getByRole('button', { name: 'Pause the table' })).toBeTruthy();
  });
});

describe('the paused banner', () => {
  test('a DM gets a Resume play button', async () => {
    mocks.access = { isDm: true, writable: true };
    mocks.get.mockResolvedValue(hold({ active: true }));
    render(<SafetyHoldBar campaignId={7} />, { wrapper });
    fireEvent.click(await screen.findByRole('button', { name: 'Resume play' }));
    expect(screen.getByRole('dialog', { name: 'Resume play' })).toBeTruthy();
  });

  test('on an archived campaign a DM is told to reactivate it, since the server refuses to resume', async () => {
    mocks.access = { isDm: true, writable: false };
    mocks.get.mockResolvedValue(hold({ active: true }));
    render(<SafetyHoldBar campaignId={7} />, { wrapper });
    expect((await screen.findByTestId('safety-banner')).textContent).toContain('reactivate it in Settings');
    expect(screen.queryByRole('button', { name: 'Resume play' })).toBeNull();
  });
});

test("Layout's own event stream refreshes the pause state, live and after a reconnect", () => {
  renderHook(() => useMembershipLiveSync(7), { wrapper });
  const handlers = mocks.handlers as CampaignEventsHandlers;
  const stale = () => client.getQueryState(queryKeys.tableSafety(7))?.isInvalidated;
  const triggers = [
    () => handlers.onEvent({ type: 'safety.hold', campaignId: 7, active: true } as CampaignEvent),
    () => handlers.onReconnect?.(),
    () => handlers.onStreamRecovery?.(),
  ];
  for (const trigger of triggers) {
    client.setQueryData(queryKeys.tableSafety(7), hold());
    expect(stale()).toBe(false);
    act(trigger);
    expect(stale()).toBe(true);
  }
});
