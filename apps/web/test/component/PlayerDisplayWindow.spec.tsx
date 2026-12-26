/** The player display window that a DM opens from the Table tab, on the whole fight page. */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { installBrowserStubs, refusal, turnWorkspace, type Route } from './support/fight';
import { fight, openFight } from './support/fightPage';

vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
  ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
  useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
}));

vi.setConfig({ testTimeout: 20_000 });

/** Stands in for the separate browser window. */
const displayWindow = () => ({ closed: false, focus: vi.fn(), location: { replace: vi.fn() } });
const open = vi.fn<() => ReturnType<typeof displayWindow> | null>();

beforeAll(() => {
  installBrowserStubs();
  Blob.prototype.text ??= function text(this: Blob) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(this);
    });
  };
});
beforeEach(() => vi.stubGlobal('open', open));
afterEach(() => {
  cleanup();
  open.mockReset();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'clipboard');
});

const LINK = '/campaigns/1/cast-sessions';
const press = (name: string) =>
  fireEvent.click(within(screen.getByRole('group', { name: 'Player display', hidden: true })).getByRole('button', { name, hidden: true }));
const status = () => screen.getByTestId('player-display-status').textContent;
const notice = () => screen.queryByTestId('player-display-notice')?.textContent;
/** What the display itself reports back to the page that opened it. */
const displaySays = (data: Record<string, unknown>) =>
  act(async () => { window.dispatchEvent(new MessageEvent('message', { origin: window.location.origin, data })); });

const otherFight = (id: number, campaignId: number): Record<string, Route> => ({
  [`GET /encounters/${id}`]: () => fight({ id, campaignId, name: `Fight ${id}` }),
  [`GET /encounters/${id}/turn`]: () => turnWorkspace(),
  [`GET /encounters/${id}/difficulty`]: () => refusal(404),
  [`POST /encounters/${id}/presence`]: () => ({ members: [] }),
});

/** Opens the fight page. Every link the server makes is new: /cast/1, /cast/2 and so on. */
async function openPage(makeLink?: Route) {
  let made = 0;
  const { server } = await openFight({
    routes: {
      [`POST ${LINK}`]: makeLink ?? (() => ({ url: `/cast/${++made}` })),
      ...otherFight(2, 1),
      ...otherFight(3, 2),
    },
  });
  await screen.findByTestId('player-display-status');
  return server;
}
const link = (n: number) => `${window.location.origin}/cast/${n}`;

test('an open display is still known in the next fight, and forgotten in another campaign', async () => {
  const server = await openPage();
  expect(status()).toBe('Display not connected.');

  const display = displayWindow();
  open.mockReturnValue(display);
  press('Open display');
  // The window opens at the click. Waiting for the link first would make the browser block it.
  expect(open).toHaveBeenCalledTimes(1);
  expect(status()).toBe('Opening the player display…');
  await waitFor(() => expect(display.location.replace).toHaveBeenCalledWith(link(1)));

  await displaySays({ type: 'ready', campaignId: 1, encounterId: 1, encounterName: 'Ambush' });
  expect(status()).toBe('Display connected · following Ambush');

  fireEvent.click(screen.getByText('Go to the other fight'));
  await waitFor(() => expect(status()).toBe('Display connected · following another encounter (Ambush)'));
  press('Reconnect/focus');
  expect(display.focus).toHaveBeenCalledTimes(1);
  expect(notice()).toBe('Focused the existing player display.');
  expect(open).toHaveBeenCalledTimes(1);
  expect(server.to('POST', LINK)).toHaveLength(1);

  fireEvent.click(screen.getByText('Go to another campaign'));
  await waitFor(() => expect(status()).toBe('Display not connected.'));
  expect(notice()).toBeUndefined();
  // A late word from the display of the campaign before does not count.
  await displaySays({ type: 'ready', campaignId: 1, encounterId: 1, encounterName: 'Ambush' });
  expect(status()).toBe('Display not connected.');
});

test('a display that stopped answering gets a new link in the same window, a closed one a new window', async () => {
  await openPage();
  const display = displayWindow();
  open.mockReturnValue(display);
  press('Open display');
  await waitFor(() => expect(display.location.replace).toHaveBeenCalledWith(link(1)));

  press('Reconnect/focus');
  expect(display.focus).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(display.location.replace).toHaveBeenLastCalledWith(link(2)));
  expect(open).toHaveBeenCalledTimes(1);

  display.closed = true;
  await displaySays({ type: 'closed', campaignId: 1 });
  expect(status()).toBe('Display window was closed. Open display to reconnect.');
  const second = displayWindow();
  open.mockReturnValue(second);
  press('Reconnect/focus');
  expect(open).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(second.location.replace).toHaveBeenCalledWith(link(3)));
});

test('a blocked window, a window closed too early and a refused link each say what went wrong', async () => {
  const server = await openPage();
  open.mockReturnValue(null);
  press('Open display');
  expect(status()).toBe('Popup blocked — allow popups for Campfire, then open the display again.');
  expect(notice()).toMatch(/^The browser blocked the player display/);
  expect(server.to('POST', LINK)).toHaveLength(0);

  const display = displayWindow();
  open.mockReturnValue(display);
  press('Open display');
  expect(notice()).toBeUndefined();
  display.closed = true;
  await waitFor(() => expect(notice()).toMatch(/^The display window closed before it could connect/));
  expect(status()).toBe('Display window was closed. Open display to reconnect.');

  server.routes[`POST ${LINK}`] = () => refusal(403, { message: 'No more displays' });
  open.mockReturnValue(displayWindow());
  press('Open display');
  await waitFor(() => expect(notice()).toMatch(/No more displays/));
  expect(status()).toBe('Display not connected.');
});

test('the link can be copied, and a browser without a clipboard is told so', async () => {
  await openPage();
  press('Copy link');
  await waitFor(() => expect(notice()).toMatch(/^Clipboard access is unavailable/));

  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  press('Copy link');
  await waitFor(() => expect(notice()).toMatch(/^A safe player-display link was copied/));
  expect(writeText).toHaveBeenCalledWith(link(2));
  expect(open).not.toHaveBeenCalled();
});
