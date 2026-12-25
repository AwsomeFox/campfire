/**
 * The other two undo messages that used to claim success after a refusal (#2347): showing an
 * entity to the players, and marking notifications as read.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import '../../src/i18n';

const mocks = vi.hoisted(() => ({ get: vi.fn(), markReadBulk: vi.fn(), markUnreadBulk: vi.fn() }));
vi.mock('../../src/lib/api', async (original) => ({
  ...(await original<typeof import('../../src/lib/api')>()),
  api: { get: mocks.get },
}));
vi.mock('../../src/app/CampaignContext', () => ({ useCampaigns: () => ({ campaigns: [] }) }));
vi.mock('../../src/features/notifications/NotificationsBell', () => ({
  useNotifications: () => ({ count: 1, markReadBulk: mocks.markReadBulk, markUnreadBulk: mocks.markUnreadBulk }),
}));

import { AnnounceProvider } from '../../src/components/Announcer';
import { EntitySecrecyControls } from '../../src/components/EntitySecrecyControls';
import NotificationsPage from '../../src/features/notifications/NotificationsPage';

const bar = () => screen.queryByTestId('undo-snackbar');
const said = () => screen.getByTestId('app-announcer-polite').textContent;
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
afterEach(cleanup);

/** The first undo is refused, the retry works. */
async function refusedThenDone(claim: string) {
  press('Undo');
  await waitFor(() => expect(bar()?.textContent).toContain('Restore failed. Try again or dismiss.'));
  // The announcer writes in the next frame.
  await act(() => new Promise<void>((resolve) => { setTimeout(resolve, 50); }));
  expect(said()).not.toBe(claim);
  press('Retry');
  await waitFor(() => expect(bar()).toBeNull());
  await waitFor(() => expect(said()).toBe(claim));
}

test('a reveal that cannot be taken back is not called hidden', async () => {
  const hideAgain = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('no')).mockResolvedValue(undefined);
  render(
    <AnnounceProvider>
      <EntitySecrecyControls entityKind="npc" entityName="Mira" hidden preview={[]} onReveal={async () => undefined} onUndoReveal={hideAgain} />
    </AnnounceProvider>,
  );
  fireEvent.click(screen.getByTestId('entity-reveal-trigger'));
  const confirm = screen.getAllByRole('button', { name: 'Reveal to players' }).at(-1)!;
  fireEvent.click(confirm);
  await waitFor(() => expect(bar()?.textContent).toContain('Revealed to players.'));
  await refusedThenDone('Hidden from players again.');
  expect(hideAgain).toHaveBeenCalledTimes(2);
});

test('notifications that stay read are not called unread', async () => {
  const item = { id: 5, campaignId: null, type: 'quest_updated', title: 'The lost ring', body: '', readAt: null, createdAt: '2026-01-01T00:00:00.000Z', data: null };
  mocks.get.mockResolvedValue({ items: [item], nextCursor: null, total: 1, hasMore: false });
  mocks.markReadBulk.mockResolvedValue({ updated: 1, updatedIds: [5] });
  mocks.markUnreadBulk.mockResolvedValueOnce({ updated: 0, updatedIds: [] }).mockResolvedValue({ updated: 1, updatedIds: [5] });
  render(<AnnounceProvider><MemoryRouter><NotificationsPage /></MemoryRouter></AnnounceProvider>);
  await screen.findByText('The lost ring');
  fireEvent.click(screen.getByRole('button', { name: 'Mark displayed (1) read' }));
  await waitFor(() => expect(bar()?.textContent).toContain('Marked 1 notification as read.'));
  await refusedThenDone('Restored notifications as unread.');
  expect(mocks.markUnreadBulk).toHaveBeenCalledTimes(2);
});
