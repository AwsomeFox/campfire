/**
 * What stands in for a part of the page that is still loading (#677): it keeps the space, and it
 * says in words that it is loading. The pages themselves are in e2e/tests/loading-skeleton.spec.ts.
 * Replaced checks of the source text (#2327).
 */
import type { ReactElement } from 'react';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { AiDmSeat, Campaign } from '@campfire/schema';
import '../../src/i18n';
import { Skeleton, SkeletonCard, SkeletonConditionalRegion, SkeletonRoute } from '../../src/components/ui';
import { ScribePanel } from '../../src/features/sessions/ScribePanel';
import AiDmCard from '../../src/features/settings/AiDmCard';
import { ProviderForm } from '../../src/features/settings/ProviderForm';
import { AT, renderAs, serve } from './support/appServer';
import { deferred, installBrowserStubs } from './support/browserStubs';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test.each<[string, string, ReactElement]>([
  ['some lines', 'Loading…', <Skeleton />],
  ['lines with their own words', 'Loading recap…', <Skeleton label="Loading recap…" />],
  ['a card', 'Loading…', <SkeletonCard />],
  ['a page', 'Loading page…', <SkeletonRoute />],
  ['the scribe', 'Loading AI scribe…', <SkeletonConditionalRegion preset="scribe" />],
  ['the attendance', 'Loading attendance…', <SkeletonConditionalRegion preset="attendance" />],
  ['the provider form', 'Loading provider settings…', <SkeletonConditionalRegion preset="provider-form" />],
])('%s: it is read out as "%s"', (_what, words, placeholder) => {
  renderAs('dm', placeholder);
  expect(screen.getByRole('status').textContent).toBe(words);
});

const seat = (extra: object) => AiDmSeat.parse({ campaignId: 1, createdAt: AT, updatedAt: AT, ...extra });

test.each([
  ['the panel, when the AI is on', { enabled: true, mode: 'co_dm' }, true],
  ['nothing, when the AI is off', { enabled: false, mode: 'off' }, false],
])('the place of the AI scribe is kept while it loads, and then it is %s', async (_what, state, shown) => {
  const answer = deferred<unknown>();
  serve({ 'GET /campaigns/1/ai-dm': () => answer.promise });
  renderAs('dm', <ScribePanel campaignId={1} isDm />);
  expect(screen.getByText('Loading AI scribe…')).toBeTruthy();
  await act(async () => answer.resolve(seat(state)));
  await waitFor(() => expect(screen.queryByText('Loading AI scribe…')).toBeNull());
  expect(screen.queryByText('AI Scribe') !== null).toBe(shown);
});

test('the AI settings and the provider form keep their place while they load', async () => {
  const [settings, provider] = [deferred<unknown>(), deferred<unknown>()];
  serve({
    'GET /campaigns/1/ai-dm': () => settings.promise,
    'GET /campaigns/1/ai-dm/readiness': () => null,
    'GET /campaigns/1/ai-provider': () => provider.promise,
  });
  renderAs('dm', <AiDmCard campaignId={1} campaign={Campaign.parse({ id: 1, name: 'Emberfall', createdAt: AT, updatedAt: AT })} onCampaignSaved={() => {}} />);
  expect(screen.getByTestId('skeleton-card')).toBeTruthy();
  await act(async () => settings.resolve(seat({})));
  await waitFor(() => expect(screen.queryByTestId('skeleton-card')).toBeNull());
  cleanup();

  renderAs('dm', <ProviderForm basePath="/campaigns/1/ai-provider" scope="campaign" />);
  expect(screen.getByText('Loading provider settings…')).toBeTruthy();
  await act(async () => provider.resolve(null));
  await waitFor(() => expect(screen.queryByText('Loading provider settings…')).toBeNull());
  expect(screen.getByLabelText('Provider')).toBeTruthy();
});
