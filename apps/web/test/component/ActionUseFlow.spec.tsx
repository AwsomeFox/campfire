/**
 * Applying a resolved action must happen once (#1474). A double click, or a retry after an
 * answer that never came, must not deal the damage twice. Replaced a check of the source text
 * (#2327).
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ActionResolveResult, ActionSpec } from '@campfire/schema';
import '../../src/i18n';
import { deferred, installBrowserStubs } from './support/browserStubs';

const post = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, post } };
});

import { ActionUsePanel } from '../../src/features/encounters/ActionUseFlow';
import { ApiError } from '../../src/lib/api';
import { queryKeys } from '../../src/lib/query';

const spec = {
  mode: 'attack',
  cost: { slot: 'action', count: 1 },
  range: { range: '', shape: '', size: '' },
  targets: { count: 0, allow: 'any' },
} as unknown as ActionSpec;
const preview = {
  chainId: 'chain-1',
  policy: 'auto',
  canApply: true,
  applied: false,
  resolution: { playerSummary: 'The axe hits.', targets: [] },
} as unknown as ActionResolveResult;

let applying: ReturnType<typeof deferred<{ undoToken: unknown }>>;
const applied = () => post.mock.calls.filter(([url]) => String(url).endsWith('/actions/apply'));
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

async function openPreview() {
  const client = new QueryClient();
  client.setQueryData(queryKeys.encounter(9), { id: 9 });
  const calls = { onDismiss: vi.fn(), onApplied: vi.fn() };
  render(
    <QueryClientProvider client={client}>
      <ActionUsePanel
        encounterId={9}
        actorCombatantId={1}
        actorName="Ogre"
        actionIndex={0}
        actionName="Axe"
        actionToken={1}
        spec={spec}
        combatants={[]}
        targetIds={[]}
        onToggleTarget={vi.fn()}
        isDm
        onError={vi.fn()}
        onPreview={vi.fn()}
        onPreviewStart={vi.fn()}
        onPreviewError={vi.fn()}
        onBackToTargets={vi.fn()}
        {...calls}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByTestId('action-use-preview'));
  await screen.findByTestId('action-use-apply');
  return { client, ...calls };
}

beforeAll(installBrowserStubs);
beforeEach(() => {
  applying = deferred();
  post.mockReset();
  post.mockImplementation((url: string) => (url.endsWith('/actions/resolve') ? Promise.resolve(preview) : applying.promise));
});
afterEach(cleanup);

describe('applying an action', () => {
  test('a second click while it is being applied does nothing', async () => {
    const { onApplied, onDismiss } = await openPreview();
    const apply = screen.getByTestId<HTMLButtonElement>('action-use-apply');
    fireEvent.click(apply);
    await waitFor(() => expect(apply.disabled).toBe(true));
    fireEvent.click(apply);
    expect(applied()).toHaveLength(1);
    expect(button('Cancel action use').disabled).toBe(true);
    expect(button('Back').disabled).toBe(true);

    await act(async () => applying.resolve({ undoToken: { token: 'undo' } }));
    await waitFor(() => expect(onDismiss).toHaveBeenCalled());
    expect(onApplied).toHaveBeenCalledWith({ token: 'undo' }, 'auto', 9);
    expect(applied()).toHaveLength(1);
  });

  test.each([
    ['the server failed', () => new ApiError(502, 'bad gateway')],
    ['the connection dropped', () => new TypeError('Failed to fetch')],
  ])('when %s it only offers to retry the same action, and reads the fight again', async (_why, failure) => {
    const { client } = await openPreview();
    fireEvent.click(screen.getByTestId('action-use-apply'));
    await act(async () => applying.reject(failure()));

    const retry = await screen.findByTestId('action-use-retry');
    expect(screen.getByTestId('action-use-unconfirmed-text')).toBeTruthy();
    expect(screen.queryByTestId('action-use-apply')).toBeNull();
    expect(button('Cancel action use').disabled).toBe(true);
    expect(button('Back').disabled).toBe(true);
    expect(client.getQueryState(queryKeys.encounter(9))?.isInvalidated).toBe(true);

    applying = deferred();
    fireEvent.click(retry);
    await waitFor(() => expect(applied()).toHaveLength(2));
    expect(applied().map(([, body]) => body)).toEqual([{ chainId: 'chain-1' }, { chainId: 'chain-1' }]);
  });

  test('when the server refused it, it can be applied again', async () => {
    await openPreview();
    fireEvent.click(screen.getByTestId('action-use-apply'));
    await act(async () => applying.reject(new ApiError(409, 'not now')));
    await waitFor(() => expect(screen.getByTestId<HTMLButtonElement>('action-use-apply').disabled).toBe(false));
    expect(screen.queryByTestId('action-use-retry')).toBeNull();
  });
});
