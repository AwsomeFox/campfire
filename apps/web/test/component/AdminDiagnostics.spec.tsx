/** Two cards of the server admin: repairing broken links in the database, and the state of the storage. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { AdminMetrics } from '@campfire/schema';
import '../../src/i18n';
import { DataRepairCard } from '../../src/features/admin/DataRepairCard';
import { MetricsCard } from '../../src/features/admin/MetricsCard';
import { refusal, stubServer, type Route } from './support/fight';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const button = (name: string) => screen.queryByRole<HTMLButtonElement>('button', { name });
const press = (name: string) => fireEvent.click(button(name)!);

describe('repairing data', () => {
  const finding = { id: 3, child_table: 'notes', child_row_id: 12, child_column: 'quest_id', parent_table: 'quests', status: 'open', version: 4, detail: 'missing' };
  async function open(routes: Record<string, Route> = {}) {
    const server = stubServer({
      'GET /admin/data-repair': () => ({ openCount: 1, history: [], actions: [{ id: 8, action: 'null', status: 'applied' }] }),
      'GET /admin/data-repair/findings': () => [finding],
      'POST /admin/data-repair/preview': () => ({ previewToken: 'seen-1', expiresAt: '2026-01-01T00:05:00.000Z', automaticBackup: true, dependentRowImpact: 2 }),
      ...routes,
    });
    render(<DataRepairCard />);
    await screen.findByText('1 open finding');
    return server;
  }
  const parent = (value: string) => fireEvent.change(screen.getByRole('textbox', { name: 'Replacement parent for finding 3' }), { target: { value } });

  test('nothing is repaired without a preview, and the repair names that preview', async () => {
    const server = await open();
    expect(button('Apply previewed repair')).toBeNull();
    parent('17');
    press('Preview relink');
    await screen.findByText(/^Previewed relink.*2 dependent rows/);
    press('Apply previewed repair');
    await waitFor(() => expect(button('Apply previewed repair')).toBeNull());
    expect(server.to('POST', '/admin/data-repair/apply').map(({ body }) => body)).toEqual([
      { findingId: 3, action: 'relink', expectedVersion: 4, previewToken: 'seen-1', replacementParentId: 17 },
    ]);
  });

  test('another parent needs another preview', async () => {
    await open();
    parent('17');
    press('Preview relink');
    await screen.findByText(/^Previewed relink/);
    parent('18');
    expect(button('Apply previewed repair')).toBeNull();
  });

  test('a new scan needs a new preview', async () => {
    const server = await open();
    press('Preview null');
    await screen.findByText(/^Previewed null/);
    press('Run integrity scan');
    await waitFor(() => expect(button('Apply previewed repair')).toBeNull());
    expect(server.to('POST', '/admin/data-repair/scan')).toHaveLength(1);
  });

  test.each(['', '0', '-4', '1.5', '1e3', 'quest'])('"%s" is no parent', async (value) => {
    await open();
    parent('17');
    expect(button('Preview relink')!.disabled).toBe(false);
    parent(value);
    expect(button('Preview relink')!.disabled).toBe(true);
  });

  test('a repair can be undone, and there is a file for support', async () => {
    const server = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Undo safely', hidden: true }));
    await waitFor(() => expect(server.to('POST', '/admin/data-repair/actions/8/undo')).toHaveLength(1));
    expect(screen.getByRole('link', { name: 'Download support bundle' }).getAttribute('href')).toBe('/api/v1/admin/data-repair/support-bundle');
  });
});

describe('the state of the storage', () => {
  function metrics(status: AdminMetrics['storage']['status']): AdminMetrics {
    return {
      version: '9.9.9', now: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:00:00.000Z', uptimeSeconds: 60, activeSessions: 1,
      counts: { users: 1, campaigns: 1, characters: 0, npcs: 0, locations: 0, quests: 0, sessions: 0, notes: 0, encounters: 0, attachments: 0, apiTokens: 0, rulePacks: 0, ruleEntries: 0 },
      database: { sizeBytes: 1024, pageCount: 1, pageSize: 1024, dbFileBytes: 1024, walBytes: null, shmBytes: null },
      storage: {
        freeBytes: null, totalBytes: null, availableBytes: null, uploadsBytes: null, backupsBytes: null, tempBytes: null,
        status, quickCheck: { status, checkedAt: null },
      },
      recentActivity: [],
    };
  }

  test('a healthy server gets no warning', async () => {
    stubServer({ 'GET /admin/metrics': () => metrics('ok') });
    render(<MetricsCard />);
    await screen.findByText('Server overview');
    expect(screen.queryByText(/Storage diagnostics/)).toBeNull();
  });

  test.each(['degraded', 'failed', 'unknown'] as const)('"%s" is said', async (status) => {
    stubServer({ 'GET /admin/metrics': () => metrics(status) });
    render(<MetricsCard />);
    expect(await screen.findByText(`Storage diagnostics: ${status}. Quick check: ${status}.`)).toBeTruthy();
  });

  test('when the numbers cannot be read one can try again, and a later failure keeps them on screen', async () => {
    const { routes } = stubServer({ 'GET /admin/metrics': () => refusal(500) });
    render(<MetricsCard />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    routes['GET /admin/metrics'] = () => metrics('ok');
    fireEvent.click(retry);
    await screen.findByText('Server overview');

    routes['POST /admin/metrics/diagnostics/quick-check'] = () => refusal(500);
    press('Run quick check');
    await screen.findByText('refused');
    expect(screen.getByText('Server overview')).toBeTruthy();
  });

  test('why a check failed stays when the numbers are read again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const server = stubServer({ 'GET /admin/metrics': () => metrics('ok'), 'POST /admin/metrics/diagnostics/quick-check': () => refusal(500) });
      render(<MetricsCard />);
      await screen.findByText('Server overview');
      press('Run quick check');
      await screen.findByText('refused');
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(server.to('GET', '/admin/metrics')).toHaveLength(2);
      expect(screen.getByText('refused')).toBeTruthy();
      press('Dismiss');
      expect(screen.queryByText('refused')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([['Run quick check', 'quick-check'], ['Run full integrity check', 'integrity-check']])('"%s" runs and shows the new state', async (name, check) => {
    let status: 'ok' | 'failed' = 'ok';
    stubServer({ 'GET /admin/metrics': () => metrics(status), [`POST /admin/metrics/diagnostics/${check}`]: () => { status = 'failed'; } });
    render(<MetricsCard />);
    await screen.findByText('Server overview');
    press(name);
    expect(await screen.findByText(/^Storage diagnostics: failed/)).toBeTruthy();
  });
});
