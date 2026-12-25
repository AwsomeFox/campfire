/** The notice that a turn has begun. Replaced checks of the source text (#2327). */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { TurnChangeBeat, type TurnChangeBeatEvent } from '../../src/features/encounters/TurnChangeBeat';
import { installBrowserStubs, setReducedMotion } from './support/browserStubs';

const beat = (extra: Partial<TurnChangeBeatEvent> = {}): TurnChangeBeatEvent => ({
  key: 1,
  combatantId: 5,
  kind: 'your-turn',
  tickerKind: 'turn',
  name: 'Mira',
  round: 1,
  identityBackground: 'rebeccapurple',
  ...extra,
});
const vibrate = vi.fn();
const takeover = () => screen.queryByTestId('turn-takeover');

beforeAll(() => {
  installBrowserStubs();
  Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });
});
beforeEach(() => {
  vi.useFakeTimers();
  vibrate.mockClear();
  setReducedMotion(false);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('TurnChangeBeat', () => {
  test('your turn is shown and felt, lets clicks through, and goes away by itself', () => {
    render(<TurnChangeBeat beat={beat()} isYourTurn />);
    expect(takeover()!.textContent).toContain('Mira');
    expect(takeover()!.closest('.pointer-events-none')).toBeTruthy();
    expect(vibrate).toHaveBeenCalledTimes(1);
    act(() => void vi.advanceTimersByTime(3_000));
    expect(takeover()).toBeNull();
    expect(screen.queryByTestId('turn-ticker')).toBeNull();
  });

  test('nothing vibrates or moves when reduced motion is asked for', () => {
    setReducedMotion(true);
    render(<TurnChangeBeat beat={beat()} isYourTurn />);
    expect(takeover()).toBeTruthy();
    expect(document.querySelector('.cf-turn-beat-motion')).toBeNull();
    expect(vibrate).not.toHaveBeenCalled();
  });

  test("the next person's turn replaces yours", () => {
    const { rerender } = render(<TurnChangeBeat beat={beat()} isYourTurn />);
    rerender(<TurnChangeBeat beat={beat({ key: 2, kind: 'turn', name: 'Goblin' })} isYourTurn={false} />);
    expect(takeover()).toBeNull();
    expect(screen.getByTestId('turn-ticker').textContent).toBe("Goblin's turn");
    rerender(<TurnChangeBeat beat={null} isYourTurn={false} />);
    expect(screen.queryByTestId('turn-ticker')).toBeNull();
  });

  test('nothing is shown before the name is known', () => {
    render(<TurnChangeBeat beat={beat({ pending: true, name: '' })} isYourTurn />);
    expect(takeover()).toBeNull();
    expect(screen.queryByTestId('turn-ticker')).toBeNull();
  });

  test('losing and regaining the turn while characters are read again does not show it twice', () => {
    const shown = beat();
    const { rerender } = render(<TurnChangeBeat beat={shown} isYourTurn={false} />);
    expect(takeover()).toBeNull();
    rerender(<TurnChangeBeat beat={shown} isYourTurn />);
    expect(takeover()).toBeTruthy();
    rerender(<TurnChangeBeat beat={shown} isYourTurn={false} />);
    expect(takeover()).toBeNull();
    rerender(<TurnChangeBeat beat={shown} isYourTurn />);
    expect(takeover()).toBeNull();
    expect(vibrate).toHaveBeenCalledTimes(1);
  });
});
