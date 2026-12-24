/** What a DM reads when "Try a sample fight" fails, on the setup card and on the Encounters page (#2301). */
import { act, cleanup, renderHook } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import i18n from '../../src/i18n';
import { ApiError } from '../../src/lib/api';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, post } };
});

import { useSampleFight } from '../../src/features/encounters/useSampleFight';

const CARD_TEXT = 'campaignOnboarding.sampleUnfinished';
const serverBroke = new ApiError(500, 'Something went wrong. Please try again later.', [], 'internal_error');

async function messageFor(error: unknown, unfinishedKey?: string) {
  post.mockRejectedValueOnce(error);
  const setError = vi.fn();
  const { result } = renderHook(() => useSampleFight(3, setError, unfinishedKey), { wrapper: MemoryRouter });
  await act(() => result.current.start());
  return setError.mock.lastCall?.[0] as string;
}

beforeEach(() => i18n.changeLanguage('en'));
afterEach(cleanup);

test.each([
  ['a server failure', serverBroke],
  ['a lost connection', new TypeError('Failed to fetch')],
])('the setup card names the sample fight and where its parts are after %s', async (_name, error) => {
  expect(await messageFor(error, CARD_TEXT)).toMatch(/sample fight was not finished.*Encounters.*Party.*delete/);
});

test('the setup card says so in Arabic, with the page names of the Arabic menu', async () => {
  await i18n.changeLanguage('ar');
  const message = await messageFor(serverBroke, CARD_TEXT);
  expect(message).toContain('لم يكتمل إنشاء القتال التجريبي');
  expect(message).toContain(i18n.t('nav.encounters'));
  expect(message).toContain(i18n.t('nav.party'));
});

test('a refusal keeps the reason the server gives', async () => {
  const refusal = new ApiError(403, 'This campaign is paused.', [], 'forbidden');
  expect(await messageFor(refusal, CARD_TEXT)).toBe('This campaign is paused.');
});

test('the Encounters page keeps its message', async () => {
  expect(await messageFor(serverBroke)).toBe('Something went wrong. Please try again later.');
});
