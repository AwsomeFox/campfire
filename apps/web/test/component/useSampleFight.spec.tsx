/** What a DM reads when "Try a sample fight" fails, on the setup card and on the Encounters page (#2301). */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { CampaignSummary } from '@campfire/schema';
import i18n from '../../src/i18n';
import { ApiError } from '../../src/lib/api';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get, post } };
});
vi.mock('../../src/app/CampaignAccessContext', () => ({ useCampaignAccess: () => ({ canDmWrite: true }) }));

import { CampaignOnboardingCard } from '../../src/features/dashboard/CampaignOnboardingCard';
import { useSampleFight } from '../../src/features/encounters/useSampleFight';

const serverBroke = new ApiError(500, 'Something went wrong. Please try again later.', [], 'internal_error');
const storageFull = new ApiError(413, 'The storage of this campaign is full.', [], 'payload_too_large');
const gatewayTimeout = new ApiError(504, 'Gateway Timeout');
const lostConnection = new TypeError('Failed to fetch');
const NOTE = 'The sample fight did not open. Part or all of it may have been made, so look in Encounters and Party before you try again.';

const emptyCampaign = { party: [], encounters: [], sessions: [] } as unknown as CampaignSummary;

function renderCard(onChange: () => void) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <CampaignOnboardingCard campaignId={3} summary={emptyCampaign} onChange={onChange} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function clickSampleFight() {
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('encounters.empty.sampleFight') }));
}

async function cardMessageFor(error: unknown) {
  post.mockRejectedValueOnce(error);
  renderCard(vi.fn());
  await clickSampleFight();
  return (await screen.findByTestId('error-note')).querySelector('span')!.textContent!;
}

beforeEach(async () => {
  get.mockImplementation(async (path: string) => (path.endsWith('/members') ? [{}] : { enabled: false, mode: 'off' }));
  await i18n.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test.each([
  ['a lost connection', lostConnection, NOTE],
  ['a timeout page from a proxy', gatewayTimeout, NOTE],
  ['a server failure', serverBroke, `${NOTE} The server answered: ${serverBroke.message}`],
  ['a refusal of a later part', storageFull, `${NOTE} The server answered: ${storageFull.message}`],
])('the setup card says what is true after %s', async (_name, error, expected) => {
  expect(await cardMessageFor(error)).toBe(expected);
});

test('the setup card says so in Arabic, with the page names of the Arabic menu and the reason', async () => {
  await i18n.changeLanguage('ar');
  const message = await cardMessageFor(storageFull);
  expect(message).toContain('ربما أُنشئ جزء منه أو كله');
  expect(message).toContain(i18n.t('nav.encounters'));
  expect(message).toContain(i18n.t('nav.party'));
  expect(message).toContain(storageFull.message);
});

test('the setup card loads the campaign again after every failure, and only then', async () => {
  const onChange = vi.fn();
  renderCard(onChange);
  for (const times of [1, 2]) {
    post.mockRejectedValueOnce(lostConnection);
    await clickSampleFight();
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(times));
  }
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByTestId('error-note')).toBeNull();
  expect(onChange).toHaveBeenCalledTimes(2);
});

test('the Encounters page keeps its message', async () => {
  post.mockRejectedValueOnce(serverBroke);
  const setError = vi.fn();
  const { result } = renderHook(() => useSampleFight(3, setError), { wrapper: MemoryRouter });
  await act(() => result.current.start());
  expect(setError).toHaveBeenLastCalledWith(serverBroke.message);
});
