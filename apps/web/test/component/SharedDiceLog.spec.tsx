/**
 * The dice log that the whole table shares (#1899): somebody else's roll arrives by itself and is
 * announced with who rolled it, but only when it is news. Replaced checks of the source text
 * (#2327). The dice themselves are in DiceRollFlight.spec.tsx.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { DiceRoll } from '@campfire/schema';

vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
  ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
  useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
}));
// Without a drawing context the dice are plain boxes, which land by themselves.
vi.mock('../../src/features/dice/dice3d', () => ({ startDiceRoll: () => null }));

import i18n from '../../src/i18n';
import { AuthContext, useAuth } from '../../src/app/auth';
import { CampaignAccessProvider } from '../../src/app/CampaignAccessContext';
import { CampaignProvider } from '../../src/app/CampaignContext';
import { RollResultToastProvider, useRollApplyDamageBridge } from '../../src/components/RollResultToastContext';
import { SharedDiceLog } from '../../src/features/dice/SharedDiceLog';
import { useRoller } from '../../src/lib/useRoller';
import { refuse, renderAs, serve } from './support/appServer';
import { deferred, installBrowserStubs, setReducedMotion } from './support/browserStubs';
import { campaign } from './support/fight';
import { liveStream } from './support/liveStream';

const ROLLS = '/campaigns/1/rolls';
/** The signed-in person has the id 1. */
const roll = (id: number, extra: Partial<DiceRoll> = {}) => ({
  id, campaignId: 1, rollerUserId: '2', rollerName: 'Brixi', expr: '2d6+4', rolls: [3, 4], total: 11,
  createdAt: new Date().toISOString(), ...extra,
}) as DiceRoll;

/** What the server has, newest first. */
let log: DiceRoll[] = [];

const onDamage = vi.fn();
function Fight() {
  useRollApplyDamageBridge(onDamage);
  return null;
}
/** The roll button of a character sheet. */
const sheetError = vi.fn();
function Sheet() {
  const { roll: rollIt } = useRoller(1, sheetError);
  return <button type="button" onClick={() => void rollIt('1d8', 'Mace')}>Mace</button>;
}
/** Without a choice, the preference is what the server's data starts with. */
function WithPreference({ animate, children }: { animate?: boolean; children: React.ReactNode }) {
  const auth = useAuth();
  const me = auth.me && { ...auth.me, user: { ...auth.me.user, animateOthersRolls: animate ?? auth.me.user.animateOthersRolls } };
  return <AuthContext.Provider value={{ ...auth, me }}>{children}</AuthContext.Provider>;
}

async function openLog({ animate, routes = {} }: { animate?: boolean; routes?: Parameters<typeof serve>[0] } = {}) {
  const api = serve({ 'GET /campaigns': () => [campaign()], [`GET ${ROLLS}`]: () => log, ...routes });
  renderAs('player', (
    <WithPreference animate={animate}>
      <CampaignProvider><CampaignAccessProvider campaignId={1}>
        <RollResultToastProvider><SharedDiceLog campaignId={1} /><Fight /><Sheet /></RollResultToastProvider>
      </CampaignAccessProvider></CampaignProvider>
    </WithPreference>
  ));
  await waitFor(() => expect(api.to('GET', ROLLS)).toHaveLength(1));
  await act(async () => {});
  return api;
}
/** Others rolled: the server has these too now, and says so. */
async function arrive(...rolls: DiceRoll[]) {
  log = [...rolls, ...log];
  await liveStream.send({ type: 'dice.rolled', rollId: rolls[0]!.id });
  await waitFor(() => expect(within(screen.getByTestId('shared-dice-log')).getAllByText(/^(Brixi|Robin)$/)).toHaveLength(log.length));
}
const toast = () => screen.queryByTestId('roll-result-toast');

beforeAll(installBrowserStubs);
beforeEach(() => {
  log = [];
  // The toast then comes at once. That others' dice tumble too has its own test.
  setReducedMotion(true);
});
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('en');
});

test.each([
  ['en', 'Brixi rolls 2d6+4 (Greatsword)'],
  ['ar', 'Brixi يرمي 2d6+4 (Greatsword)'],
])('in %s, a roll of somebody else says who rolled, and cannot be applied as damage', async (language, words) => {
  await i18n.changeLanguage(language);
  setReducedMotion(false);
  await openLog();
  await arrive(roll(1, { label: 'Greatsword' }));
  // The dice tumble here as well, and then the result shows.
  expect(screen.getByTestId('dice-roll-overlay').getAttribute('data-dice')).toBe('6,6');
  await waitFor(() => expect(toast()?.textContent).toContain(words), { timeout: 10_000 });
  expect(screen.queryByTestId('roll-result-apply')).toBeNull();
}, 15_000);

test('the rolls that were there before, old ones, own ones and ones typed in by hand are not announced', async () => {
  log = [roll(1)];
  setReducedMotion(false);
  await openLog();
  await arrive(
    roll(4, { source: 'manual', rolls: [] }),
    roll(3, { rollerUserId: '1', rollerName: 'Robin' }),
  );
  await arrive(roll(5, { createdAt: new Date(Date.now() - 9000).toISOString() }));
  expect(screen.queryByTestId('dice-roll-overlay')).toBeNull();
  expect(toast()).toBeNull();
});

test('two rolls at once are announced, three only appear in the log', async () => {
  setReducedMotion(false);
  await openLog();
  await arrive(roll(3), roll(2), roll(1));
  expect(screen.queryByTestId('dice-roll-overlay')).toBeNull();
  await arrive(roll(5), roll(4));
  expect(screen.queryByTestId('dice-roll-overlay')).not.toBeNull();
});

test('whoever turned it off only sees the rolls of others in the log', async () => {
  setReducedMotion(false);
  await openLog({ animate: false });
  await arrive(roll(1));
  expect(screen.queryByTestId('dice-roll-overlay')).toBeNull();
  expect(toast()).toBeNull();
});

test('it asks again only when the live connection is gone, once a minute, and when it is back', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const api = await openLog();
  await liveStream.status('connected');
  const asked = () => api.to('GET', ROLLS).length;
  await waitFor(() => expect(asked()).toBe(2));
  await act(async () => { vi.advanceTimersByTime(120_000); });
  expect(asked()).toBe(2);

  await liveStream.status('reconnecting');
  await waitFor(() => expect(asked()).toBe(3));
  await act(async () => { vi.advanceTimersByTime(59_000); });
  expect(asked()).toBe(3);
  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(asked()).toBe(4);
  await liveStream.reconnect();
  expect(asked()).toBe(5);
});

const trayRoll = async () => {
  fireEvent.click(await screen.findByText(/^Advanced/));
  fireEvent.submit((await screen.findByRole('textbox', { name: 'Dice expression' })).closest('form')!);
};
test.each([
  ['the log', trayRoll, '20'],
  ['a character sheet', async () => { fireEvent.click(screen.getByRole('button', { name: 'Mace' })); }, '8'],
])('one\'s own dice from %s are in the air before the server answers, and gone when it refuses', async (_where, press, sides) => {
  setReducedMotion(false);
  const answer = deferred<Response>();
  const api = await openLog({ routes: { 'POST /campaigns/1/roll': () => answer.promise } });
  await press();
  await waitFor(() => expect(api.to('POST', '/campaigns/1/roll')).toHaveLength(1));
  expect(screen.getByTestId('dice-roll-overlay').getAttribute('data-dice')).toBe(sides);
  await act(async () => answer.resolve(refuse(500)));
  await waitFor(() => expect(screen.queryByTestId('dice-roll-overlay')).toBeNull());
  expect(toast()).toBeNull();
});
