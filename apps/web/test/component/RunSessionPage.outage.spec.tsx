/**
 * How sure the fight page is that it shows the truth: what it says about the live connection,
 * what it blocks while that is down, and who may go on anyway, for how long. The rules without
 * the page are in encounter-sync-state.unit.spec.ts.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { focusManager } from '@tanstack/react-query';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { formatDateTime } from '../../src/lib/format';
import { queryKeys } from '../../src/lib/query';
import { installBrowserStubs, refusal, refusesClicks, type Route } from './support/fight';
import { fight, goblin, openFight, orc } from './support/fightPage';
import { liveStream } from './support/liveStream';

vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
  ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
  useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
}));

vi.setConfig({ testTimeout: 20_000 });
beforeAll(installBrowserStubs);
beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  focusManager.setFocused(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Page = Awaited<ReturnType<typeof openFight>>;

const chip = () => screen.getByTestId('encounter-sync-chip');
const state = () => chip().textContent;
const banner = () => screen.queryByTestId('encounter-sync-banner')?.textContent ?? null;
const confirmButton = () => screen.queryByTestId('encounter-sync-override-confirm');
const ownConfirmButton = () => screen.queryByTestId('encounter-sync-own-override-confirm');
const goingOnAnyway = () => screen.queryByTestId('encounter-sync-override-active')?.textContent ?? null;
const nextTurnBlocked = () => refusesClicks(screen.getByTestId('encounter-header-next-turn'));
const hpBlocked = (id: number) =>
  refusesClicks(within(screen.getByTestId(`combatant-row-${id}`)).getByRole('button', { name: /^Reduce .* HP by 1 /, hidden: true }));

const never: Route = () => new Promise(() => {});
const otherFight = fight({ id: 2, name: 'Bridge', combatants: [goblin, orc], currentCombatantId: orc.id });
const twoFights: Record<string, Route> = {
  'GET /encounters/2': () => otherFight,
  'GET /encounters/2/difficulty': () => refusal(404),
  'POST /encounters/2/presence': () => ({ members: [] }),
};

const elsewhere: Record<string, Route> = {
  'GET /encounters/3': () => fight({ id: 3, campaignId: 2, name: 'Elsewhere' }),
  'GET /encounters/3/difficulty': () => refusal(404),
  'POST /encounters/3/presence': () => ({ members: [] }),
};

/** Until the page shows what the reads have told it. */
const rendered = () => act(() => new Promise<void>((done) => { setTimeout(done, 0); }));

/** Until nothing is being read. From here on the page reads only when something tells it to, not by the clock. */
async function quiet({ view }: Page) {
  focusManager.setFocused(false);
  await waitFor(() => expect(view.client.isFetching()).toBe(0));
  await rendered();
}
async function open(options?: Parameters<typeof openFight>[0]): Promise<Page> {
  const page = await openFight(options);
  await quiet(page);
  return page;
}
const readAgain = ({ view }: Page) => act(() => view.client.refetchQueries({ queryKey: queryKeys.encounter(1), exact: true }));
async function goTo(link: string, title: string) {
  fireEvent.click(screen.getByText(link));
  await screen.findByRole('heading', { name: title, hidden: true });
}
const goToOtherFight = () => goTo('Go to the other fight', 'Bridge');
const goBack = () => goTo('Back to the first fight', 'Ambush');

describe('what it says about the connection', () => {
  test.each([
    ['connected', 'Live', null, 'Live'],
    ['reconnecting', 'Reconnecting', 'Reconnecting — combat actions paused until live again.', 'Reconnecting — acting on possibly stale data until live again.'],
    ['offline', 'Offline', 'Offline — showing last-known encounter. Combat actions are paused.', 'Offline — showing last-known encounter. Acting on possibly stale data until sync returns.'],
    ['stopped', 'Stale', 'Live updates interrupted — combat actions paused until resynced.', 'Live updates interrupted — acting on possibly stale data until resynced.'],
  ] as const)('%s', async (status, says, explains, afterGoingOn) => {
    await open();
    await liveStream.status(status);
    expect(state()).toBe(says);
    expect(banner()).toBe(explains);
    expect(nextTurnBlocked()).toBe(status !== 'connected');
    if (status === 'connected') {
      expect(confirmButton()).toBeNull();
      return;
    }
    fireEvent.click(confirmButton()!);
    expect(state()).toBe(says);
    expect(banner()).toBe(afterGoingOn);
    expect(nextTurnBlocked()).toBe(false);
  });

  test('the character sheets in the list go by the connection alone, also for who goes on anyway', async () => {
    const page = await open();
    const sheets = () => screen.queryByText(/^Character sheets/)?.textContent ?? null;
    page.server.routes['GET /encounters/1'] = () => refusal(503);
    await readAgain(page);
    await waitFor(() => expect(state()).toBe('Stale'));
    expect(sheets()).toBeNull();
    await liveStream.status('offline');
    expect(sheets()).toBe('Character sheets offline — reconnecting…');
    fireEvent.click(confirmButton()!);
    expect(sheets()).toBe('Character sheets offline — reconnecting…');
    await liveStream.status('reconnecting');
    expect(sheets()).toBe('Character sheets may be out of date — reconnecting…');
  });

  test('a first connection gets six seconds before it counts as an outage, also across two fights', async () => {
    const page = await open({ routes: twoFights });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    const pass = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
    await liveStream.status('connecting');
    expect(state()).toBe('Connecting');
    expect(banner()).toBe('Connecting to live updates…');
    expect(confirmButton()).toBeNull();
    expect(nextTurnBlocked()).toBe(true);

    await pass(3_000);
    await goToOtherFight();
    expect(state()).toBe('Connecting');
    await pass(3_100);
    expect(state()).toBe('Offline');
    expect(confirmButton()).toBeTruthy();

    // The next one starts from zero.
    await liveStream.status('connected');
    await liveStream.status('connecting');
    await pass(4_000);
    expect(state()).toBe('Connecting');
    expect(page.view.client.getQueryData(queryKeys.encounter(2))).toBeTruthy();
  });
});

test('a first connection gets its six seconds in every campaign', async () => {
  await open({ routes: elsewhere });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
  const pass = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
  await liveStream.status('connecting');
  await pass(6_100);
  expect(state()).toBe('Offline');
  await goTo('Go to another campaign', 'Elsewhere');
  expect(state()).toBe('Connecting');
  await pass(4_000);
  expect(state()).toBe('Connecting');
  await pass(2_100);
  expect(state()).toBe('Offline');
});

describe('what it says about the last read', () => {
  test.each([
    ['an error of the server', () => refusal(503)],
    ['no answer at all', () => { throw new TypeError('Failed to fetch'); }],
  ])('after %s the fight is stale, until a read works again', async (_name, answer) => {
    const page = await open();
    page.server.routes['GET /encounters/1'] = answer;
    await readAgain(page);
    await waitFor(() => expect(state()).toBe('Stale'));
    expect(nextTurnBlocked()).toBe(true);
    expect(confirmButton()).toBeTruthy();

    page.server.routes['GET /encounters/1'] = () => fight();
    await readAgain(page);
    await waitFor(() => expect(state()).toBe('Live'));
    expect(nextTurnBlocked()).toBe(false);
  });

  test('a refusal is an answer, not an outage', async () => {
    const page = await open();
    page.server.routes['GET /encounters/1'] = () => refusal(403, { message: 'No longer yours.' });
    await readAgain(page);
    await waitFor(() => expect(screen.getByText('No longer yours.')).toBeTruthy());
    expect(state()).toBe('Live');
  });

  test('says when it last read this fight, and only this one', async () => {
    const page = await open({ routes: twoFights });
    const readAt = () => page.view.client.getQueryState(queryKeys.encounter(1))!.dataUpdatedAt;
    const says = (at: number) => `Last synced ${formatDateTime(at, { dateStyle: 'medium', timeStyle: 'short' })}`;
    const first = readAt();
    expect(chip().title).toBe(says(first));

    vi.spyOn(Date, 'now').mockReturnValue(first + 3_600_000);
    await readAgain(page);
    await waitFor(() => expect(chip().title).toBe(says(first + 3_600_000)));
    expect(chip().title).not.toBe(says(first));

    page.server.routes['GET /encounters/1'] = () => refusal(503);
    vi.mocked(Date.now).mockReturnValue(first + 7_200_000);
    await readAgain(page);
    await waitFor(() => expect(state()).toBe('Stale'));
    expect(chip().title).toBe(says(first + 3_600_000));
    expect(screen.getByTestId('encounter-sync-banner').title).toBe(says(first + 3_600_000));
  });

  test('a read that was cut short does not count', async () => {
    const page = await open();
    const said = chip().title;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000);
    page.server.routes['GET /encounters/1'] = never;
    void page.view.client.refetchQueries({ queryKey: queryKeys.encounter(1), exact: true });
    await rendered();
    await act(() => page.view.client.cancelQueries({ queryKey: queryKeys.encounter(1), exact: true }));
    await rendered();
    expect(chip().title).toBe(said);
  });

  test('trouble with one fight does not follow you into the next', async () => {
    const page = await open({ routes: twoFights });
    await goToOtherFight();
    await quiet(page);
    await goBack();
    await quiet(page);
    // Fight 2 is known already. It shows at once, and its next read takes long.
    page.server.routes['GET /encounters/2'] = never;

    page.server.routes['GET /encounters/1'] = () => refusal(503);
    await readAgain(page);
    await waitFor(() => expect(state()).toBe('Stale'));
    await goToOtherFight();
    expect(state()).toBe('Live');
    expect(chip().title).toBe('');

    page.server.routes['GET /encounters/1'] = never;
    await goBack();
    await liveStream.reconnect();
    expect(state()).toBe('Stale');
    await goToOtherFight();
    expect(state()).toBe('Live');
  });
});

describe('going on anyway', () => {
  const goOn = async () => {
    await liveStream.status('reconnecting');
    expect(nextTurnBlocked()).toBe(true);
    fireEvent.click(confirmButton()!);
    expect(nextTurnBlocked()).toBe(false);
    expect(confirmButton()).toBeNull();
    expect(goingOnAnyway()).toBe('Override active — acting on possibly stale data until sync returns.');
  };
  const asksAgain = () => {
    expect(nextTurnBlocked()).toBe(true);
    expect(confirmButton()).toBeTruthy();
    expect(goingOnAnyway()).toBeNull();
  };

  test('lasts through the outage and into another fight, but not into the next outage', async () => {
    await open({ routes: twoFights });
    await goOn();
    await liveStream.status('offline');
    expect(nextTurnBlocked()).toBe(false);
    await goToOtherFight();
    expect(nextTurnBlocked()).toBe(false);
    expect(goingOnAnyway()).toBeTruthy();

    await liveStream.status('connected');
    await waitFor(() => expect(state()).toBe('Live'));
    expect(goingOnAnyway()).toBeNull();
    await liveStream.status('offline');
    asksAgain();
  });

  test('ends when another campaign opens, which has a connection of its own', async () => {
    await open({ routes: elsewhere });
    await goOn();
    await goTo('Go to another campaign', 'Elsewhere');
    expect(state()).toBe('Connecting');
    expect(goingOnAnyway()).toBeNull();
    await liveStream.status('reconnecting');
    asksAgain();
    // Nor does it come back with the first campaign.
    await goBack();
    await liveStream.status('reconnecting');
    asksAgain();
  });

  test('ends when somebody else signs in, and is not theirs or yours after it', async () => {
    const page = await open();
    await goOn();
    page.signIn({ userId: 3 });
    expect(state()).toBe('Connecting');
    expect(goingOnAnyway()).toBeNull();
    await liveStream.status('reconnecting');
    asksAgain();
    page.signIn({ userId: 1 });
    await liveStream.status('reconnecting');
    asksAgain();
  });

  test('ends when you are no longer the DM, and does not come back when you are again', async () => {
    const page = await open();
    await goOn();
    page.signIn({ role: 'viewer' });
    await waitFor(() => expect(screen.queryByTestId('encounter-header-next-turn')).toBeNull());
    expect(goingOnAnyway()).toBeNull();
    expect(confirmButton()).toBeNull();
    expect(banner()).toBe('Reconnecting — combat actions paused until live again.');
    page.signIn({ role: 'dm' });
    await screen.findByTestId('encounter-header-next-turn');
    asksAgain();
  });

  test('is not possible while it is not sure who you are, and has to be chosen again after that', async () => {
    const page = await open();
    page.signIn({ staleIdentity: true });
    expect(state()).toBe('Offline');
    expect(nextTurnBlocked()).toBe(true);
    expect(confirmButton()).toBeNull();
    page.signIn({ staleIdentity: false });
    expect(state()).toBe('Live');

    await goOn();
    page.signIn({ staleIdentity: true });
    expect(nextTurnBlocked()).toBe(true);
    expect(goingOnAnyway()).toBeNull();
    expect(confirmButton()).toBeNull();
    page.signIn({ staleIdentity: false });
    expect(state()).toBe('Reconnecting');
    asksAgain();
  });

  test('a player goes on with the own character only, and only while they are a player', async () => {
    const page = await open({ role: 'player' });
    await liveStream.status('reconnecting');
    expect(confirmButton()).toBeNull();
    expect(hpBlocked(11)).toBe(true);
    fireEvent.click(ownConfirmButton()!);
    expect(hpBlocked(11)).toBe(false);
    expect(ownConfirmButton()).toBeNull();
    expect(confirmButton()).toBeNull();
    expect(goingOnAnyway()).toContain('Your combatant only');
    expect(banner()).toBe('Reconnecting — you can still update your own combatant until live again.');
    expect(refusesClicks(screen.getByTestId('workspace-end-turn'))).toBe(true);

    page.signIn({ role: 'player', staleIdentity: true });
    expect(ownConfirmButton()).toBeNull();
    expect(goingOnAnyway()).toBeNull();
    page.signIn({ role: 'player' });
    expect(hpBlocked(11)).toBe(true);
    expect(ownConfirmButton()).toBeTruthy();

    page.signIn({ role: 'viewer', userId: 2 });
    expect(ownConfirmButton()).toBeNull();
  });

  test('a DM who also plays a character is asked about the whole fight only', async () => {
    await open({ encounter: fight({ combatants: [goblin, { ...orc, controllerUserId: 1 }], currentCombatantId: goblin.id }) });
    await liveStream.status('reconnecting');
    expect(confirmButton()).toBeTruthy();
    expect(ownConfirmButton()).toBeNull();
  });

  test('a player with nobody in the fight is not asked', async () => {
    await open({ role: 'player', encounter: otherFight });
    await liveStream.status('reconnecting');
    expect(state()).toBe('Reconnecting');
    expect(ownConfirmButton()).toBeNull();
  });
});
