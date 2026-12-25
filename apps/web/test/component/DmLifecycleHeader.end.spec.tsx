/** When the DM can end a fight, and that nobody else gets these controls (issue #420). */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { DmLifecycleHeader, type Props } from '../../src/features/encounters/DmLifecycleHeader';
import { dmLifecycleActions } from '../../src/features/encounters/encounterLifecycleActions';

afterEach(cleanup);

function renderHeader(status: 'preparing' | 'running' | 'ended', canDmWrite = true) {
  const props: Props = {
    canDmWrite,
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
  };
  return { props, ...render(<DmLifecycleHeader {...props} />) };
}

describe('DmLifecycleHeader: ending a fight', () => {
  test('End is offered while the fight runs', () => {
    const { props } = renderHeader('running');
    fireEvent.click(screen.getByRole('button', { name: 'End' }));
    expect(props.onRequestEnd).toHaveBeenCalledTimes(1);
  });

  test.each(['preparing', 'ended'] as const)('End is not offered while the fight is %s', (status) => {
    renderHeader(status);
    expect(screen.queryByRole('button', { name: 'End' })).toBeNull();
    expect(screen.getAllByRole('button').length).toBeGreaterThan(0);
  });

  test('without the right to run the fight there are no controls at all', () => {
    const { container } = renderHeader('running', false);
    expect(container.childElementCount).toBe(0);
  });
});
