/**
 * Saving without a connection (#1534): the app's own query client lets a save fail at once, so that
 * what the page showed too early goes back. By default the library waits for the connection and says
 * nothing. Replaced a check of the source text (#2327).
 */
import { MutationObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';
import { queryClient } from '../../src/lib/query';

afterEach(() => onlineManager.setOnline(true));

test('a save without a connection is tried and fails, instead of waiting', async () => {
  onlineManager.setOnline(false);
  const undo = vi.fn();
  const save = new MutationObserver(queryClient, {
    mutationFn: () => Promise.reject(new TypeError('Failed to fetch')),
    onError: undo,
  });
  save.mutate(undefined).catch(() => {});
  await vi.waitFor(() => expect(undo).toHaveBeenCalledTimes(1));
  expect(save.getCurrentResult().status).toBe('error');
});
