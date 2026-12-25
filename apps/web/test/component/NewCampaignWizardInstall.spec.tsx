/** The new-campaign wizard shows what the server says about a rules download (issue #2322). */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { RulePack, RulePackInstallJob } from '@campfire/schema';
import '../../src/i18n';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get, post } };
});
vi.mock('../../src/app/auth', () => ({ useAuth: () => ({ isAdmin: true, me: { user: { id: 1 } } }) }));

import { NewCampaignWizard } from '../../src/features/home/NewCampaignWizard';

const START = Date.parse('2026-12-24T10:00:00.000Z');
const LOST = /cannot reach the server right now/;
const FAILED = /The rules could not be installed/;

/** The server of these tests. */
let online: boolean;
let packs: RulePack[];
let jobs: RulePackInstallJob[];

function job(source: RulePackInstallJob['source'], patch: Partial<RulePackInstallJob> = {}): RulePackInstallJob {
  const now = new Date(START).toISOString();
  return {
    id: `${source}-${jobs.length}`, source, status: 'running', progress: [], totalSections: 9, completedSections: 1,
    outcome: null, pack: null, added: null, skippedExisting: null, changed: null, removed: null, preview: null,
    error: null, createdAt: now, updatedAt: now, ...patch,
  };
}

function pack(slug: string, name: string): RulePack {
  return {
    id: 1, slug, name, version: '1', license: 'CC-BY-4.0', sourceUrl: '', kind: 'base', extendsPackSlug: null,
    entryCount: 3, usageCount: 0, installedAt: new Date(START).toISOString(),
  };
}

function finishInstall() {
  jobs = [{ ...jobs[0]!, status: 'completed', completedSections: 9 }];
  packs = [pack('open5e-srd', 'Open5e SRD')];
}

async function wait(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

async function openWizard() {
  render(
    <MemoryRouter>
      <NewCampaignWizard onClose={() => undefined} onCreated={() => undefined} />
    </MemoryRouter>,
  );
  await wait(0);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'The Salt Road' } });
  fireEvent.click(screen.getByRole('button', { name: /Next: rule system/ }));
  await wait(0);
}

const installRequests = () => post.mock.calls.filter(([url]) => String(url).endsWith('/rules/packs/install'));
const createdWith = () => post.mock.calls.find(([url]) => String(url).endsWith('/campaigns'))?.[1] as object;
const radio = (name: string) => screen.getByRole<HTMLButtonElement>('radio', { name });

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  sessionStorage.clear();
  online = true;
  packs = [];
  jobs = [];
  get.mockReset().mockImplementation(async (url: string) => {
    if (!online) throw new TypeError('Failed to fetch');
    return url.endsWith('/install-jobs') ? jobs : packs;
  });
  post.mockReset().mockImplementation(async (url: string) => {
    if (!online) throw new TypeError('Failed to fetch');
    if (!url.endsWith('/install')) return { id: 5 };
    jobs = [job('open5e', { status: 'pending', completedSections: 0 }), ...jobs];
    return jobs[0];
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test('a lost connection is not a failed install: the wizard keeps asking and then uses the rules', async () => {
  await openWizard();
  fireEvent.click(screen.getByRole('button', { name: 'Install the rules' }));
  await wait(0);

  online = false;
  await wait(20_000);
  expect(screen.getByText(LOST)).toBeTruthy();
  expect(screen.queryByText(FAILED)).toBeNull();
  expect(screen.getByRole('button', { name: 'Installing…' })).toBeTruthy();

  online = true;
  await wait(1_000);
  expect(screen.queryByText(LOST)).toBeNull();
  expect(screen.getByText('0 of 9 parts downloaded')).toBeTruthy();

  finishInstall();
  await wait(1_000);
  expect(radio('Open5e SRD').getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Create campaign' }));
  await wait(0);
  expect(createdWith()).toMatchObject({ ruleSystem: 'open5e-srd' });
});

test('after more than five minutes it says that the server still works on it and keeps watching', async () => {
  await openWizard();
  fireEvent.click(screen.getByRole('button', { name: 'Install the rules' }));
  await wait(4 * 60_000);
  expect(screen.queryByText(/takes longer than usual/)).toBeNull();
  await wait(2 * 60_000);
  expect(screen.getByText(/takes longer than usual/)).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();

  finishInstall();
  await wait(1_000);
  expect(radio('Open5e SRD')).toBeTruthy();
});

test('the install failed only when the job says so, with the reason of the server', async () => {
  await openWizard();
  fireEvent.click(screen.getByRole('button', { name: 'Install the rules' }));
  await wait(0);
  jobs = [{ ...jobs[0]!, status: 'failed', error: 'Open5e answered 503' }];
  await wait(1_000);
  expect(screen.getByRole('alert').textContent).toMatch(FAILED);
  expect(screen.getByRole('alert').textContent).toContain('The server said: Open5e answered 503');
  expect(screen.getByRole('button', { name: 'Install the rules' }).getAttribute('aria-disabled')).toBeNull();
});

test('a start whose answer was lost is found again in the job list', async () => {
  await openWizard();
  post.mockImplementationOnce(async () => {
    jobs = [job('open5e')];
    throw new TypeError('Failed to fetch');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Install the rules' }));
  await wait(0);
  expect(screen.getByText('1 of 9 parts downloaded')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('a start that the server refuses says so and can be repeated', async () => {
  await openWizard();
  post.mockRejectedValueOnce(new Error('No'));
  fireEvent.click(screen.getByRole('button', { name: 'Install the rules' }));
  await wait(0);
  expect(screen.getByRole('alert').textContent).toMatch(/did not confirm the install.*\(No\)/);
  fireEvent.click(screen.getByRole('button', { name: 'Install the rules' }));
  await wait(0);
  expect(installRequests()).toHaveLength(2);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('a start whose answer was lost shows why the server could not finish the download', async () => {
  await openWizard();
  post.mockImplementationOnce(async () => {
    jobs = [job('open5e')];
    throw new TypeError('Failed to fetch');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Install the rules' }));
  await wait(0);
  jobs = [{ ...jobs[0]!, status: 'failed', error: 'Open5e answered 503' }];
  await wait(1_000);
  expect(screen.getByRole('alert').textContent).toMatch(FAILED);
  expect(screen.getByRole('alert').textContent).toContain('The server said: Open5e answered 503');
});

test('the reason is also shown when the download failed before the wizard saw it run', async () => {
  jobs = [job('open5e', { id: 'old', status: 'failed', error: 'old' })];
  await openWizard();
  expect(screen.queryByRole('alert')).toBeNull();
  post.mockImplementationOnce(async () => {
    jobs = [job('open5e', { status: 'failed', error: 'Open5e answered 503' }), ...jobs];
    online = false;
    throw new TypeError('Failed to fetch');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Install the rules' }));
  await wait(0);
  expect(screen.getByText(LOST)).toBeTruthy();
  online = true;
  await wait(1_000);
  expect(screen.getByRole('alert').textContent).toContain('The server said: Open5e answered 503');

  // The next start is refused: that is the news now, not the failure before it.
  post.mockRejectedValueOnce(new Error('No'));
  fireEvent.click(screen.getByRole('button', { name: 'Install the rules' }));
  await wait(0);
  expect(screen.getByRole('alert').textContent).toMatch(/did not confirm the install.*\(No\)/);
});

test('pressing Install again without a connection does not hide why the first download failed', async () => {
  await openWizard();
  post.mockImplementationOnce(async () => {
    jobs = [job('open5e')];
    online = false;
    throw new TypeError('Failed to fetch');
  });
  const press = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Install the rules' }));
    await wait(0);
  };
  await press();
  await press();
  expect(screen.getByText(LOST)).toBeTruthy();
  jobs = [{ ...jobs[0]!, status: 'failed', error: 'Open5e answered 503' }];
  online = true;
  await wait(1_000);
  expect(screen.getByRole('alert').textContent).toContain('The server said: Open5e answered 503');

  // Seen now. A press that does not reach the server does not bring it back as news.
  online = false;
  await press();
  online = true;
  await wait(1_000);
  expect(screen.queryByText(/Open5e answered 503/)).toBeNull();
});

test('rules of a completed download are used although the offline cache still has the old pack list', async () => {
  await openWizard();
  fireEvent.click(screen.getByRole('button', { name: 'Install the rules' }));
  await wait(0);
  jobs = [{ ...jobs[0]!, status: 'completed', pack: pack('open5e-srd', 'Open5e SRD') }];
  await wait(1_000);
  expect(radio('Open5e SRD').getAttribute('aria-checked')).toBe('true');
  expect(screen.queryByRole('button', { name: 'Install the rules' })).toBeNull();
});

test('"Create without the rules" uses rules that have arrived in the meantime', async () => {
  await openWizard();
  packs = [pack('open5e-srd', 'Open5e SRD')];
  fireEvent.click(screen.getByRole('button', { name: 'Create without the rules' }));
  await wait(0);
  expect(createdWith()).toMatchObject({ ruleSystem: 'open5e-srd' });
});

test('a download that already runs is picked up on opening', async () => {
  jobs = [job('open5e', { completedSections: 3 }), job('open5e', { id: 'old', status: 'failed', error: 'old' })];
  await openWizard();
  expect(screen.getByText('3 of 9 parts downloaded')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Installing…' }));
  finishInstall();
  await wait(1_000);
  expect(radio('Open5e SRD')).toBeTruthy();
  expect(installRequests()).toHaveLength(0);
});

test('Install does not start a second download when one was started elsewhere', async () => {
  await openWizard();
  jobs = [job('open5e')];
  fireEvent.click(screen.getByRole('button', { name: 'Install the rules' }));
  await wait(0);
  expect(screen.getByText('1 of 9 parts downloaded')).toBeTruthy();
  expect(installRequests()).toHaveLength(0);
});

test('another game says which download it waits for', async () => {
  jobs = [job('open5e')];
  await openWizard();
  fireEvent.click(radio('Pathfinder 2e'));
  expect(screen.getByText(/D&D 5e SRD is still downloading/)).toBeTruthy();
  expect(screen.getByText('Downloading the rules…')).toBeTruthy();
  const install = screen.getByRole('button', { name: 'Install the rules' });
  expect(install.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(install);
  await wait(0);
  expect(installRequests()).toHaveLength(0);

  finishInstall();
  await wait(1_000);
  expect(screen.queryByText(/still downloading/)).toBeNull();
  expect(install.getAttribute('aria-disabled')).toBeNull();
});

test('None / homebrew is advised only for a game that is not in the list', async () => {
  packs = [pack('pathfinder-1e', 'Pathfinder 1e SRD')];
  await openWizard();
  expect(radio('Pathfinder 1e SRD')).toBeTruthy();
  expect(screen.getByText(/If your game is not in the list, bring your own book and choose None \/ homebrew/)).toBeTruthy();
});
