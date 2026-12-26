/**
 * The dice that tumble over the page while a roll is on its way (#1352): each roll gets its own
 * throw and its own numbers, and the result always arrives, also when the picture never does.
 * What happens without WebGL is in DiceRollOverlay.spec.tsx. The drawing itself is replaced by a
 * stand-in here. Replaced checks of the source text (#2327).
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { DiceRoll } from '@campfire/schema';
import '../../src/i18n';
import type { Dice3dHandle, Dice3dOptions } from '../../src/features/dice/dice3d';
import { installBrowserStubs } from './support/browserStubs';

/** Every throw that was started, oldest first. */
const { throws } = vi.hoisted(() => ({
  throws: [] as { options: Dice3dOptions; settle: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }[],
}));
vi.mock('../../src/features/dice/dice3d', () => ({
  startDiceRoll: (_canvas: HTMLCanvasElement, options: Dice3dOptions): Dice3dHandle => {
    const started = { options, settle: vi.fn(), dispose: vi.fn() };
    throws.push(started);
    return started;
  },
}));

import { buildOverlayDice, DICE_ROLL_MAX_SETTLE_MS, DiceRollOverlay } from '../../src/components/DiceRollOverlay';
import { RollResultToastProvider, useRollResultToast } from '../../src/components/RollResultToastContext';

const overlay = () => screen.queryByTestId('dice-roll-overlay');
const roll = (extra: Partial<DiceRoll>) =>
  ({ id: 1, campaignId: 1, rollerUserId: '1', expr: '1d20', rolls: [13], total: 13, label: null, createdAt: '2026-01-01T00:00:00.000Z', ...extra }) as DiceRoll;

let dice: ReturnType<typeof useRollResultToast>;
function Page() {
  dice = useRollResultToast();
  return null;
}
const openPage = () => render(<RollResultToastProvider><Page /></RollResultToastProvider>);

beforeAll(installBrowserStubs);
beforeEach(() => {
  throws.length = 0;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test('the dice are in the air until the answer comes, then land on its numbers, then the result shows', async () => {
  openPage();
  act(() => dice.beginRollAnimation('2d20kh1+1d4'));
  expect(overlay()?.getAttribute('data-phase')).toBe('tumbling');
  await waitFor(() => expect(throws).toHaveLength(1));
  expect(throws[0]!.options.sides).toEqual([20, 20, 4]);
  expect(throws[0]!.settle).not.toHaveBeenCalled();

  act(() => dice.showRoll(roll({
    expr: '2d20kh1+1d4',
    rolls: [3, 20, 2],
    total: 22,
    terms: [
      { term: '2d20kh1', rolls: [3, 20], kept: [20], value: 20 },
      { term: '+1d4', rolls: [2], value: 2 },
    ] as DiceRoll['terms'],
  })));
  await waitFor(() => expect(overlay()?.getAttribute('data-phase')).toBe('settling'));
  expect(throws[0]!.settle).toHaveBeenLastCalledWith(
    [{ value: 3, kept: false }, { value: 20, kept: true }, { value: 2, kept: true }],
    'crit',
  );
  // Not before they have landed.
  expect(screen.queryByTestId('roll-result-toast')).toBeNull();
  act(() => throws[0]!.options.onSettled());
  expect(overlay()).toBeNull();
  expect(screen.getByTestId('roll-result-toast').textContent).toContain('22');
});

// The message, the sound and the dice must agree on what is critical.
test.each([
  ['a 20 in a pool of two dice is nothing special', { expr: '2d20', rolls: [20, 5], total: 25 }, null],
  ['a natural 1 is a fumble', { expr: '1d20', rolls: [1], total: 1 }, 'fumble'],
])('%s', async (_name, result, flavor) => {
  openPage();
  act(() => dice.beginRollAnimation(result.expr));
  await waitFor(() => expect(throws).toHaveLength(1));
  act(() => dice.showRoll(roll(result)));
  await waitFor(() => expect(throws[0]!.settle).toHaveBeenCalledWith(result.rolls.map((value) => ({ value, kept: true })), flavor));
});

test('rolling the same dice again while the first are in the air is a new throw', async () => {
  openPage();
  act(() => dice.beginRollAnimation('1d20'));
  await waitFor(() => expect(throws).toHaveLength(1));
  act(() => dice.beginRollAnimation('1d20'));
  await waitFor(() => expect(throws).toHaveLength(2));
  // Each throw holds a drawing context, and a browser has only a few of them.
  expect(throws[0]!.dispose).toHaveBeenCalledTimes(1);

  act(() => dice.showRoll(roll({ id: 2, rolls: [7], total: 7 })));
  await waitFor(() => expect(throws[1]!.settle).toHaveBeenCalledWith([{ value: 7, kept: true }], null));
  expect(throws[0]!.settle).not.toHaveBeenCalled();
});

test('a roll that failed takes its dice away', async () => {
  openPage();
  act(() => dice.beginRollAnimation('1d20'));
  await waitFor(() => expect(throws).toHaveLength(1));
  act(() => dice.cancelRollAnimation());
  expect(overlay()).toBeNull();
  expect(throws[0]!.dispose).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('roll-result-toast')).toBeNull();
});

const thrown = (extra: Partial<Parameters<typeof DiceRollOverlay>[0]> = {}) => (
  <DiceRollOverlay dice={buildOverlayDice([20], [17], [true])} phase="settling" onSettled={() => {}} {...extra} />
);

/** Waits for the dice without moving the clock that the test holds. */
const dicePicked = () => act(async () => {
  while (!throws[0]?.settle.mock.calls.length) await new Promise((done) => setImmediate(done));
});

test('dice that start only after the answer came still get its numbers', async () => {
  render(thrown());
  expect(throws).toHaveLength(0);
  await waitFor(() => expect(throws[0]?.settle).toHaveBeenCalledWith([{ value: 17, kept: true }], null));
});

test('another dice theme does not restart dice that are in the air', async () => {
  const view = render(thrown({ phase: 'tumbling', theme: 'nocturne' }));
  await waitFor(() => expect(throws).toHaveLength(1));
  view.rerender(thrown({ phase: 'tumbling', theme: 'dragon_ruby' }));
  await act(async () => {});
  expect(throws).toHaveLength(1);
  expect(throws[0]!.options.theme).toBe('nocturne');
});

test('the result arrives once, also when the picture stands still, as in a tab in the background', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const onSettled = vi.fn();
  render(thrown({ onSettled }));
  await dicePicked();
  act(() => { vi.advanceTimersByTime(DICE_ROLL_MAX_SETTLE_MS - 1); });
  expect(onSettled).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(1); });
  expect(onSettled).toHaveBeenCalledTimes(1);
  act(() => throws[0]!.options.onSettled());
  expect(onSettled).toHaveBeenCalledTimes(1);
});

test('waiting long for the picture does not cut the flight short', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const onSettled = vi.fn();
  render(thrown({ onSettled }));
  // Nearly all of the time passes before the dice are there.
  act(() => { vi.advanceTimersByTime(DICE_ROLL_MAX_SETTLE_MS - 1); });
  expect(throws).toHaveLength(0);
  await dicePicked();
  act(() => { vi.advanceTimersByTime(DICE_ROLL_MAX_SETTLE_MS - 1); });
  expect(onSettled).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(1); });
  expect(onSettled).toHaveBeenCalledTimes(1);
});

test('no star when the critical die is one of those that are not drawn', async () => {
  // Only 24 dice of a large roll are drawn; here the 20 is the 25th.
  const faces = Array.from({ length: 25 }, (_, i) => (i === 24 ? 20 : 5));
  const all = (kept: number) => buildOverlayDice(faces.map(() => 20), faces, faces.map((_, i) => i === kept));
  const view = render(thrown({ dice: all(24), flavor: 'crit', colorVisionAssist: true }));
  expect(screen.queryByTestId('dice-roll-overlay-assist-glyph')).toBeNull();
  view.unmount();
  faces[3] = 20;
  render(thrown({ dice: all(3), flavor: 'crit', colorVisionAssist: true }));
  expect(screen.getByTestId('dice-roll-overlay-assist-glyph').getAttribute('data-result')).toBe('crit');
});
