/**
 * The short "The AI applied X. Undo" message (#2347), on both pages that offer it: it says that
 * the action was reversed only after the server reversed it.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useNavigate, useParams } from 'react-router-dom';
import type { EncounterWithCombatants } from '@campfire/schema';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '../../src/i18n';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../src/lib/api', async (original) => ({
  ...(await original<typeof import('../../src/lib/api')>()),
  api: { get: mocks.get, post: mocks.post },
}));
const auth = vi.hoisted(() => ({
  me: { user: { id: 'u1', username: 'dm', displayName: 'Dm' }, memberships: [] }, ready: true, isAdmin: false, roleIn: () => 'dm',
}));
vi.mock('../../src/app/auth', () => ({ useAuth: () => auth }));
vi.mock('../../src/lib/useCampaignEvents', () => ({ useCampaignEvents: () => undefined }));

import { AnnounceProvider } from '../../src/components/Announcer';
import { ApiError } from '../../src/lib/api';
import { invalidateAiDm } from '../../src/lib/query';
import AiTablePage from '../../src/features/ai-dm/AiTablePage';
import { AiDmLiveActivityProvider, useAiDmLiveActivity } from '../../src/features/ai-dm/useAiDmLiveActivity';
import { EncounterAiDriverPanel } from '../../src/features/ai-dm/EncounterAiDriverPanel';

const REVERSED = "Reversed the AI's last action.";
const REFUSED = 'The server could not undo it.';
const encounter = { id: 3, campaignId: 7, combatants: [] } as unknown as EncounterWithCombatants;

let client: QueryClient;
/** What the server holds for each campaign. */
let armed: Record<number, { chainId: string; actionName: string } | null>;
let answer: { resolve: () => void; reject: (reason: Error) => void };
let go: (path: string) => void;
let unhandled: unknown[];
const onUnhandled = (reason: unknown) => { unhandled.push(reason); };

function Nav() {
  const navigate = useNavigate();
  go = (path) => { void navigate(path); };
  return null;
}
function FightPage() {
  const campaignId = Number(useParams().campaignId);
  const activity = useAiDmLiveActivity();
  return (
    <AiDmLiveActivityProvider value={{ ...activity, mode: 'driver', live: true }}>
      <EncounterAiDriverPanel campaignId={campaignId} encounterId={3} encounter={encounter} isDm canCompose />
    </AiDmLiveActivityProvider>
  );
}

/** A page of its own for each campaign, as in router.tsx. */
const TablePage = () => <AiTablePage key={useParams().campaignId} />;

async function arm(campaignId: number, chainId: string, actionName: string) {
  armed[campaignId] = { chainId, actionName };
  await act(async () => invalidateAiDm(client, campaignId));
}
const bar = () => screen.queryByTestId('undo-snackbar');
const said = () => screen.getByTestId('app-announcer-polite').textContent;
const settle = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 20); }));
const undoPosts = () => mocks.post.mock.calls.map(([path]) => path as string);
async function press(name: 'Undo' | 'Retry') {
  fireEvent.click(await screen.findByRole('button', { name }));
  await settle();
}
async function reply(outcome: 'success' | 404 | 500) {
  if (outcome === 'success') answer.resolve();
  else answer.reject(new ApiError(outcome, outcome === 500 ? REFUSED : 'Nothing to undo.'));
  await settle();
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  armed = { 7: null, 8: null };
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
  // jsdom has none of these.
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
  window.HTMLElement.prototype.scrollTo ??= () => undefined;
  mocks.get.mockReset().mockImplementation(async (path: string) => {
    const campaignId = Number(/campaigns\/(\d+)/.exec(path)?.[1]);
    if (path.endsWith('/ai-dm')) return { campaignId, mode: 'driver', enabled: true, tokenBudget: 0, tokensUsed: 0 };
    if (path.endsWith('/ai-dm/session')) {
      return {
        campaignId, status: 'idle', state: 'running', phase: 'active', collaborative: false, scene: null, lastNarration: null,
        lastTurnAt: null, turnCount: 0, stuck: null, levers: [], actingDm: null, vote: null, takeoverRequestedBy: null,
        lastUndoableCommit: armed[campaignId],
      };
    }
    if (path.includes('/transcript')) return { items: [], nextCursor: null };
    if (/\/(characters|encounters|tool-confirmations)$/.test(path)) return [];
    throw new ApiError(404, 'Not in this test.');
  });
  mocks.post.mockReset().mockImplementation(() => new Promise<void>((resolve, reject) => { answer = { resolve, reject }; }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  process.off('unhandledRejection', onUnhandled);
});

describe.each([['AI table', TablePage], ['fight', FightPage]] as const)('undo of an AI action on the %s page', (_name, Page) => {
  beforeEach(async () => {
    render(
      <QueryClientProvider client={client}>
        <AnnounceProvider>
          <MemoryRouter initialEntries={['/c/7']}>
            <Nav />
            <Routes>
              <Route path="/c/:campaignId" element={<Page />} />
              <Route path="/c/:campaignId/quests" element={null} />
            </Routes>
          </MemoryRouter>
        </AnnounceProvider>
      </QueryClientProvider>,
    );
    await settle();
    await arm(7, 'chain-1', 'Fire Bolt');
    await waitFor(() => expect(bar()?.textContent).toContain('The AI applied Fire Bolt.'));
  });

  test('success closes the message and says so, only after the server answered', async () => {
    await press('Undo');
    expect(undoPosts()).toEqual(['/api/v1/campaigns/7/ai-dm/undo']);
    expect(said()).toBe('');
    await reply('success');
    expect(bar()).toBeNull();
    await waitFor(() => expect(said()).toBe(REVERSED));
  });

  test('a refusal keeps the message without a claim, shows the reason once, and a retry can succeed', async () => {
    await press('Undo');
    await reply(500);
    expect(said()).toBe('');
    expect(bar()?.textContent).toContain('Restore failed. Try again or dismiss.');
    expect(screen.getAllByText(REFUSED)).toHaveLength(1);
    expect(screen.getByText(REFUSED).closest('[role="alert"]')).toBeTruthy();

    await press('Retry');
    expect(undoPosts()).toHaveLength(2);
    expect(screen.queryByText(REFUSED)).toBeNull();
    await reply('success');
    expect(bar()).toBeNull();
    await waitFor(() => expect(said()).toBe(REVERSED));
  });

  test('an action that was already undone removes the message without a claim or an error', async () => {
    await press('Undo');
    await reply(404);
    expect(bar()).toBeNull();
    expect(said()).toBe('');
    expect(screen.queryByText('Nothing to undo.')).toBeNull();
  });

  test('a new action after a refusal gets its own message, not the old failure', async () => {
    await press('Undo');
    await reply(500);
    await arm(7, 'chain-2', 'Shield');
    await waitFor(() => expect(bar()?.textContent).toContain('The AI applied Shield.'));
    expect(bar()?.textContent).not.toContain('Restore failed');
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
  });

  test.each(['success', 404] as const)('an answer (%s) leaves the message of a newer action alone, and only one undo runs at a time', async (outcome) => {
    await press('Undo');
    await arm(7, 'chain-2', 'Shield');
    await waitFor(() => expect(bar()?.textContent).toContain('The AI applied Shield.'));
    await press('Undo');
    expect(undoPosts()).toHaveLength(1);
    expect(bar()?.textContent).toContain('Restore failed. Try again or dismiss.');
    await reply(outcome);
    expect(bar()).not.toBeNull();
    await press('Retry');
    expect(undoPosts()).toHaveLength(2);
  });

  test('success is said also when the DM has opened another page of the campaign', async () => {
    await press('Undo');
    await act(async () => go('/c/7/quests'));
    await reply('success');
    await waitFor(() => expect(said()).toBe(REVERSED));
  });

  test.each(['success', 404, 500] as const)('an answer (%s) that comes after a switch changes and says nothing in the other campaign', async (outcome) => {
    await press('Undo');
    await act(async () => go('/c/8'));
    await settle();
    await arm(8, 'chain-8', 'Ice Knife');
    await waitFor(() => expect(bar()?.textContent).toContain('The AI applied Ice Knife.'));
    await reply(outcome);
    expect(bar()?.textContent).toContain('The AI applied Ice Knife.');
    expect(said()).toBe('');
    expect(screen.queryByText(REFUSED)).toBeNull();
  });

  test('the button that stays on the page shows a refusal, and nothing is left unhandled', async () => {
    const more = screen.queryByTestId('ai-table-more');
    if (more) fireEvent.click(more);
    fireEvent.click(await screen.findByRole('button', { name: "Undo the AI's last action" }));
    await settle();
    await reply(500);
    expect(screen.getAllByText(REFUSED)).toHaveLength(1);
    expect(unhandled).toEqual([]);
  });
});
