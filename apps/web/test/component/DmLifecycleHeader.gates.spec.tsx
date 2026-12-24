/** The DM's fight controls while a request runs, during a safety pause, and in an outage. */
import { render, screen, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { DmLifecycleHeader, TurnTimerControl, type Props } from '../../src/features/encounters/DmLifecycleHeader';
import { dmLifecycleActions } from '../../src/features/encounters/encounterLifecycleActions';
import { refusesClicks } from './support/fight';

afterEach(cleanup);

function renderHeader(status: 'preparing' | 'running' | 'ended', overrides: Partial<Props> = {}) {
  const props: Props = {
    canDmWrite: true,
    lifecycle: dmLifecycleActions(status),
    headerBusy: false,
    riskyBlocked: false,
    safetyHoldActive: false,
    needsInitiativeCount: 0,
    initiativeRollSupported: true,
    hasNoCombatants: false,
    undoTurnDisabled: false,
    nextTurnAriaKeyshortcuts: undefined,
    nextTurnTitle: 'Next turn',
    deleteLabel: 'Delete',
    onRollInitiative: vi.fn(),
    onStart: vi.fn(),
    onUndoTurn: vi.fn(),
    onNextTurn: vi.fn(),
    onRequestEnd: vi.fn(),
    onRequestReopen: vi.fn(),
    onRequestDelete: vi.fn(),
    ...overrides,
  };
  render(<DmLifecycleHeader {...props} />);
  return screen.getAllByRole('button');
}

describe('DmLifecycleHeader', () => {
  test.each(['preparing', 'running', 'ended'] as const)(
    'while a request runs in a %s fight, every control is off and none blames the connection or the table',
    (status) => {
      const blocked = { riskyBlocked: true, safetyHoldActive: true };
      const gated = renderHeader(status, blocked);
      expect(gated.every(refusesClicks)).toBe(true);
      expect(gated.every((button) => button.getAttribute('aria-disabled') === 'true')).toBe(true);
      cleanup();

      const busy = renderHeader(status, { ...blocked, headerBusy: true });
      expect(busy).toHaveLength(gated.length);
      for (const button of busy) {
        expect(button.hasAttribute('disabled'), button.textContent!).toBe(true);
        expect(button.getAttribute('aria-disabled')).toBeNull();
      }
    },
  );

  test('a safety pause stops the turn from moving, and says so, but does not stop the fight from ending', () => {
    renderHeader('running', { safetyHoldActive: true });
    expect(refusesClicks(screen.getByTestId('encounter-header-next-turn'))).toBe(true);
    expect(refusesClicks(screen.getByRole('button', { name: /Undo turn/ }))).toBe(true);
    expect(screen.getAllByText(/table has called a safety pause/).length).toBeGreaterThan(0);
    expect(refusesClicks(screen.getByRole('button', { name: /^End/ }))).toBe(false);
  });
});

test('the turn timer presets are off when the control is', () => {
  const { container } = render(<TurnTimerControl turnTimerSeconds={60} onSetTurnTimerSeconds={vi.fn()} disabled />);
  const presets = [...container.querySelectorAll('button')];
  expect(presets.length).toBeGreaterThan(0);
  expect(presets.every((button) => button.disabled)).toBe(true);
});
