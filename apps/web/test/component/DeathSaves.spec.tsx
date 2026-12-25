/**
 * Which reason a death-save control gives for being off (#1933). While the connection is being
 * restored it stays reachable and says so. For someone who may not use it, or while a roll is
 * under way, it is simply off: waiting for the connection would not help them. Replaced a
 * check of the source text (#2327).
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { DeathSaveTracker } from '../../src/features/encounters/combat/DeathSaves';

const REASON = 'Paused while reconnecting to live updates.';

function controls(props: { canEditPermission: boolean; busy: boolean }) {
  render(
    <DeathSaveTracker
      successes={1}
      failures={0}
      canRoll
      syncBlocked
      syncBlockedReason={REASON}
      onSet={vi.fn()}
      onRoll={vi.fn()}
      {...props}
    />,
  );
  return screen.getAllByRole<HTMLButtonElement>('button');
}

afterEach(cleanup);

describe('death-save controls while the connection is being restored', () => {
  test('stay reachable and give the reason', () => {
    const all = controls({ canEditPermission: true, busy: false });
    expect(all).toHaveLength(7);
    for (const control of all) {
      expect(control.disabled).toBe(false);
      expect(control.getAttribute('aria-disabled')).toBe('true');
    }
    expect(screen.getAllByRole('button', { description: new RegExp(REASON) })).toHaveLength(7);
  });

  test.each([
    ['for someone who may not change them', { canEditPermission: false, busy: false }, 6],
    ['while a roll is under way', { canEditPermission: true, busy: true }, 7],
  ])('are plainly off %s', (_who, props, count) => {
    const all = controls(props);
    expect(all).toHaveLength(count);
    for (const control of all) expect(control.disabled).toBe(true);
    expect(document.body.textContent).not.toContain(REASON);
  });
});
