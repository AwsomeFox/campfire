/**
 * The switch that makes every change of the AI wait for a DM (#2303): it shows the server's
 * setting, also when the server refuses or does not answer.
 *
 * `ai-approval-switch.spec.ts` proves in a browser that the setting does what it says.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '../../src/i18n';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../src/lib/api', async (original) => ({
  ...(await original<typeof import('../../src/lib/api')>()),
  api: { get: mocks.get, post: mocks.post },
}));

import { ApiError } from '../../src/lib/api';
import { invalidateAiDm } from '../../src/lib/query';
import { ApprovalSwitch, useApprovalSwitch } from '../../src/features/ai-dm/ApprovalSwitch';

let client: QueryClient;
/** What the server holds; a read answers with it. */
let server: { collaborative: boolean };

function Page({ campaignId }: { campaignId: number }) {
  const approval = useApprovalSwitch(campaignId);
  return <>{approval.problem && <p data-testid="problem">{approval.problem}</p>}<ApprovalSwitch approval={approval} /></>;
}
const page = (campaignId = 7) => <QueryClientProvider client={client}><Page campaignId={campaignId} /></QueryClientProvider>;
const theSwitch = () => screen.findByRole('switch', { name: 'Approve every change before it happens' });
const isOn = (on: boolean) => waitFor(async () => expect((await theSwitch()).getAttribute('aria-checked')).toBe(String(on)));

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  server = { collaborative: false };
  mocks.get.mockReset().mockImplementation(async () => ({ ...server }));
  mocks.post.mockReset().mockImplementation(async (_path: string, body: { enabled: boolean }) => {
    server = { collaborative: body.enabled };
    return { ...server };
  });
});
afterEach(() => cleanup());

test('it says what each position means, and what happens to changes that already wait', async () => {
  render(page());
  const help = document.getElementById((await theSwitch()).getAttribute('aria-describedby')!)!.textContent;
  expect(help).toContain('On: nothing the AI wants to change in the game happens until a DM approves it. Until then, only DMs read that part of the story.');
  expect(help).toContain('Off: most of the AI\'s changes happen at once');
  expect(help).toContain('neither approves nor cancels changes that are already waiting');
});

test('it is off until a DM presses it, and goes on and off again', async () => {
  render(page());
  await isOn(false);
  fireEvent.click(await theSwitch());
  await isOn(true);
  expect(mocks.post).toHaveBeenLastCalledWith('/api/v1/campaigns/7/ai-dm/collaborative', { enabled: true }, expect.anything());
  fireEvent.click(await theSwitch());
  await isOn(false);
  expect(mocks.post).toHaveBeenLastCalledWith('/api/v1/campaigns/7/ai-dm/collaborative', { enabled: false }, expect.anything());
});

test('it follows a change made by another DM', async () => {
  render(page());
  await isOn(false);
  server = { collaborative: true };
  act(() => invalidateAiDm(client, 7));
  await isOn(true);
});

test('while the server does not answer it keeps the old setting, says it is saving and sends nothing twice', async () => {
  let answer!: (session: { collaborative: boolean }) => void;
  mocks.post.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  render(page());
  await isOn(false);
  (await theSwitch()).focus();
  fireEvent.click(await theSwitch());
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saving…'));
  await isOn(false);
  fireEvent.click(await theSwitch());
  expect(mocks.post).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(await theSwitch());

  server = { collaborative: true };
  await act(async () => answer(server));
  await isOn(true);
  expect(screen.getByRole('status').textContent).toBe('');
});

test('a refusal is shown with its reason, and the switch stays where it was', async () => {
  mocks.post.mockRejectedValue(new ApiError(403, 'Not a DM.'));
  render(page());
  await isOn(false);
  fireEvent.click(await theSwitch());
  expect((await screen.findByTestId('problem')).textContent).toMatch(/refused.*stays as it was.*Not a DM\./);
  await isOn(false);
});

test.each([
  ['no answer', new DOMException('timed out', 'TimeoutError')],
  ['a broken gateway', new ApiError(502, 'Bad Gateway')],
])('after %s it does not claim to know, until the server reports the new setting', async (_name, error) => {
  mocks.post.mockRejectedValue(error);
  render(page());
  await isOn(false);
  fireEvent.click(await theSwitch());
  expect((await screen.findByTestId('problem')).textContent).toContain('may or may not have changed');

  server = { collaborative: true };
  act(() => invalidateAiDm(client, 7));
  await isOn(true);
  expect(screen.queryByTestId('problem')).toBeNull();

  // Another DM switches it back later: the old problem must not return.
  server = { collaborative: false };
  act(() => invalidateAiDm(client, 7));
  await isOn(false);
  expect(screen.queryByTestId('problem')).toBeNull();
});

test('a problem in one campaign is not shown in another', async () => {
  mocks.post.mockRejectedValue(new ApiError(403, 'Not a DM.'));
  const view = render(page());
  fireEvent.click(await theSwitch());
  await screen.findByTestId('problem');
  view.rerender(page(8));
  await theSwitch();
  expect(screen.queryByTestId('problem')).toBeNull();
});

test('without the setting there is no switch, only a way to read it again', async () => {
  mocks.get.mockRejectedValue(new Error('offline'));
  render(page());
  expect((await screen.findByRole('alert')).textContent).toBe('The approval setting could not be read.');
  expect(screen.queryByRole('switch')).toBeNull();
  server = { collaborative: true };
  mocks.get.mockImplementation(async () => ({ ...server }));
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await isOn(true);
});
