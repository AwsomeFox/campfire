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

import { AnnounceProvider } from '../../src/components/Announcer';
import { KeyboardCommandProvider } from '../../src/components/KeyboardCommandProvider';
import { PauseTableButton, SafetyHoldBar } from '../../src/components/SafetyHoldBar';
import { Dialog } from '../../src/components/ui';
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
    /** One per request sent, in order. */
    let answers: Array<{ resolve: (value: TableSafetyHold) => void; reject: (reason: Error) => void }>;
    const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const live = async (state: TableSafetyHold) => {
      mocks.get.mockResolvedValue(state);
      await act(async () => { client.setQueryData(queryKeys.tableSafety(7), state); });
      // Once for the new state to be drawn, once for what the page does about it.
      await wait(20);
      await wait(20);
    };
    const paused = hold({ active: true, activationCount: 1, updatedAt: '2026-01-01T00:01:00.000Z' });
    const resumed = hold({ activationCount: 1, updatedAt: '2026-01-01T00:02:00.000Z' });

    beforeEach(async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      answers = [];
      mocks.post.mockImplementation(() => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }));
      render(<AnnounceProvider><PauseTableButton campaignId={7} /><SafetyHoldBar campaignId={7} /></AnnounceProvider>, { wrapper });
      await wait(20);
      fireEvent.click(screen.getByTestId('safety-hold-btn'));
      fireEvent.click(screen.getByTestId('safety-confirm-submit'));
      await wait(20);
    });
    afterEach(() => { vi.useRealTimers(); });

    test('it says so after 5 seconds, and a late pause still shows after the dialog was closed', async () => {
      const dialog = within(screen.getByRole('dialog'));
      await wait(4_000);
      expect(dialog.queryByTestId('safety-problem')).toBeNull();
      await wait(1_500);
      expect(dialog.getByTestId('safety-problem').textContent).toContain('hasn’t gone through yet, so say it out loud');

      fireEvent.click(dialog.getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      // The warning stays on the page after the dialog is gone.
      expect(screen.getByTestId('safety-bar').textContent).toContain('say it out loud');

      mocks.get.mockResolvedValue(paused);
      await act(async () => answers[0].resolve(paused));
      expect(await screen.findByTestId('safety-banner')).toBeTruthy();
    });

    test('a quick second press sends nothing, but after 5 seconds a new press sends a new request', async () => {
      const submit = screen.getByTestId('safety-confirm-submit');
      fireEvent.click(submit);
      await wait(20);
      expect(answers).toHaveLength(1);
      await wait(5_100);
      expect(submit.getAttribute('aria-disabled')).toBeNull();
      fireEvent.click(submit);
      fireEvent.click(submit);
      await wait(20);
      expect(answers).toHaveLength(2);

      mocks.get.mockResolvedValue(paused);
      await act(async () => answers[1].resolve(paused));
      expect(await screen.findByTestId('safety-banner')).toBeTruthy();
    });

    test.each(['success', 'failure'] as const)('once the table was paused and resumed, a late %s says nothing', async (outcome) => {
      await live(paused);
      expect(screen.getByTestId('safety-banner')).toBeTruthy();
      await live(resumed);
      await wait(6_000);
      expect(screen.queryByTestId('safety-bar')).toBeNull();

      // The server cannot be asked again just now, so only the late answer could change the page.
      mocks.get.mockRejectedValue(new Error('offline'));
      await act(async () => {
        if (outcome === 'success') answers[0].resolve(paused);
        else answers[0].reject(new Error('timeout'));
      });
      await wait(20);
      expect(screen.queryByTestId('safety-bar')).toBeNull();
      expect(screen.getByTestId('safety-hold-btn')).toBeTruthy();

      // And the table can be paused again.
      fireEvent.click(screen.getByTestId('safety-hold-btn'));
      fireEvent.click(screen.getByTestId('safety-confirm-submit'));
      await wait(20);
      expect(answers).toHaveLength(2);
    });

    test('a pause and resume that this page never saw also settles the request', async () => {
      await wait(5_100);
      expect(screen.getByTestId('safety-bar').textContent).toContain('hasn’t gone through yet');
      await live(resumed);
      expect(screen.queryByTestId('safety-bar')).toBeNull();
    });

    test('a failure after the dialog was closed is shown on the page, and can be closed', async () => {
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      await act(async () => answers[0].reject(new Error('timeout')));
      await wait(20);
      const bar = within(screen.getByTestId('safety-bar'));
      expect(bar.getByText(/say it out loud and try again/)).toBeTruthy();
      fireEvent.click(bar.getByRole('button', { name: 'Close' }));
      await wait(20);
      expect(screen.queryByTestId('safety-bar')).toBeNull();
    });
  });
});

test('with a dialog open, a screen reader still hears that the pause failed', async () => {
  mocks.post.mockRejectedValue(new Error('offline'));
  render(
    <AnnounceProvider>
      <KeyboardCommandProvider campaignId={7}><SafetyHoldBar campaignId={7} /></KeyboardCommandProvider>
      <Dialog title="Quick capture" onBackdropClick={() => {}}><input aria-label="Note" /></Dialog>
    </AnnounceProvider>,
    { wrapper },
  );
  fireEvent.keyDown(screen.getByLabelText('Note'), { key: 'x', ctrlKey: true, shiftKey: true });
  const announcer = screen.getByTestId('app-announcer-assertive');
  await waitFor(() => expect(announcer.textContent).toContain('say it out loud and try again'));
  expect(announcer.closest('[inert]')).toBeNull();
  expect(screen.getByTestId('safety-bar').closest('[inert]')).not.toBeNull();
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
