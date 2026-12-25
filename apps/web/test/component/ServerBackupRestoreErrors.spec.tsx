/** What a server admin reads when a backup is refused or a restore is undone (issue #2305). */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import '../../src/i18n';

vi.mock('../../src/app/auth', () => ({ useAuth: () => ({ me: null, refresh: vi.fn() }) }));

import { ServerBackupWorkflowCard } from '../../src/features/admin/ServerBackupWorkflowCard';

const problem = (status: number, code: string, message: string) =>
  new Response(JSON.stringify({ status, code, message }), { status });

function serve(answers: Record<string, () => Response>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const name = Object.keys(answers).find((key) => url.endsWith(key));
    return name ? answers[name]() : problem(404, 'not_found', 'no status');
  }));
}

function inspectFile(container: HTMLElement) {
  fireEvent.change(container.querySelector('input[type="file"]')!, {
    target: { files: [new File(['zip'], 'backup.zip')] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Inspect (dry-run)' }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('says why a newer backup is refused and does not offer to restore it', async () => {
  const message = 'This backup was made by Campfire 99.4.0, which is newer than this server (0.14.1).';
  serve({ '/backup/inspect': () => problem(400, 'bad_request', message) });
  const { container } = render(<MemoryRouter><ServerBackupWorkflowCard /></MemoryRouter>);
  inspectFile(container);

  expect(await screen.findByText(message)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Restore archive…' }) as HTMLButtonElement).disabled).toBe(true);
});

test('says that the earlier data is back when a restore was undone', async () => {
  const message = 'The database in this backup could not be opened, so the restore was undone.';
  serve({
    '/backup/inspect': () => new Response(JSON.stringify({
      app: 'campfire', kind: 'server-backup', formatVersion: 3, appVersion: '0.14.1', schemaVersion: 1,
      createdAt: '2026-12-24T10:00:00.000Z', dbEntry: 'db/campfire.db', dbBytes: 1, uploadCount: 0, uploads: [],
      aiKeySource: 'env', aiKeyIncluded: false, aiCredentialCount: 0, attachmentChecksums: [],
      reconciliation: { generation: 'g', totalAttachments: 0, missing: 0, changed: 0, orphanCount: 0, clean: true, orphans: [] },
    })),
    '/backup/restore': () => problem(500, 'internal_error', message),
  });
  const { container } = render(<MemoryRouter><ServerBackupWorkflowCard /></MemoryRouter>);
  inspectFile(container);
  await screen.findByRole('region', { name: 'Backup inspection results' });
  fireEvent.click(screen.getByRole('button', { name: 'Restore archive…' }));

  const dialog = screen.getByRole('alertdialog');
  fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'RESTORE' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Restore server' }));
  expect(await within(dialog).findByText(message)).toBeTruthy();
});
