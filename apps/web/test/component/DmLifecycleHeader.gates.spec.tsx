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

describe('Start and the hint below it', () => {
  const start = () => screen.getByRole('button', { name: 'Start' });
  /** What a screen reader adds to the name of the button. */
  const described = () => (start().getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent);

  test.each<[string, Partial<Props>, RegExp]>([
    ['nobody was added', { hasNoCombatants: true }, /Add at least one combatant/],
    ['initiative is missing', { needsInitiativeCount: 2 }, /Roll initiative for all combatants/],
  ])('while %s, a screen reader hears the hint once', (_name, props, hint) => {
    renderHeader('preparing', props);
    expect(refusesClicks(start())).toBe(true);
    expect(described()).toEqual([screen.getByText(hint).textContent]);
  });

  test('during a safety pause it hears that reason as well', () => {
    renderHeader('preparing', { hasNoCombatants: true, safetyHoldActive: true });
    expect(described()).toEqual([
      expect.stringMatching(/Add at least one combatant/),
      expect.stringMatching(/table has called a safety pause/),
    ]);
  });

  test('a ready roster needs no hint', () => {
    renderHeader('preparing');
    expect(refusesClicks(start())).toBe(false);
    expect(described()).toEqual([]);
  });
});

test('the turn timer presets are off when the control is', () => {
  const { container } = render(<TurnTimerControl turnTimerSeconds={60} onSetTurnTimerSeconds={vi.fn()} disabled />);
  const presets = [...container.querySelectorAll('button')];
  expect(presets.length).toBeGreaterThan(0);
  expect(presets.every((button) => button.disabled)).toBe(true);
});
