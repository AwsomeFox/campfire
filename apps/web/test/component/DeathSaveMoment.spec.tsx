/** A death save, as seen on the combatant's row, in the player's own header and in the log. */
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { EncounterEvent } from '@campfire/schema';
import '../../src/i18n';
import { DeathSaveTracker } from '../../src/features/encounters/combat/DeathSaves';
import type { DeathSaveOutcome } from '../../src/features/encounters/combat/deathSaveOutcome';
import { PlayerVitalsHeader } from '../../src/features/encounters/PlayerVitalsHeader';
import { CombatLog } from '../../src/features/encounters/CombatLog';
import { combatant, installBrowserStubs } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(cleanup);

describe('DeathSaveTracker', () => {
  function tracker(outcome: DeathSaveOutcome | null) {
    render(
      <DeathSaveTracker
        successes={1} failures={1} canEditPermission canRoll busy={false} syncBlocked={false}
        onSet={vi.fn()} onRoll={vi.fn()} outcome={outcome}
      />,
    );
    const flashes = (id: string) => screen.getByTestId(id).classList.contains('cf-death-save-pips-flash');
    return { success: flashes('death-save-success-pips'), failure: flashes('death-save-failure-pips') };
  }

  test.each<[DeathSaveOutcome['kind'], number, { success: boolean; failure: boolean }]>([
    ['success', 14, { success: true, failure: false }],
    ['failure', 4, { success: false, failure: true }],
    ['revive', 20, { success: false, failure: false }],
  ])('a %s (rolled %i) is shown, and flashes only the marks it changed', (kind, natural, flashing) => {
    expect(tracker({ kind, natural })).toEqual(flashing);
    const banner = screen.getByTestId('death-save-outcome');
    expect(banner.getAttribute('data-outcome-kind')).toBe(kind);
    // The page announces the same roll. A second live region would say it twice.
    expect(banner.closest('[role="status"], [role="alert"], [aria-live]')).toBeNull();
  });

  test('shows nothing between rolls', () => {
    expect(tracker(null)).toEqual({ success: false, failure: false });
    expect(screen.queryByTestId('death-save-outcome')).toBeNull();
  });
});

describe('PlayerVitalsHeader', () => {
  const rollButton = () => screen.queryByRole('button', { name: 'Roll a death save' }) as HTMLButtonElement | null;
  function header(deathState: 'dying' | 'stable', props: Partial<ComponentProps<typeof PlayerVitalsHeader>> = {}) {
    const onRollDeathSave = vi.fn();
    render(
      <PlayerVitalsHeader
        combatants={[combatant({ id: 11, kind: 'character', name: 'Aria', hpCurrent: 0, deathState })]}
        charactersById={new Map()}
        onRollDeathSave={onRollDeathSave}
        {...props}
      />,
    );
    return onRollDeathSave;
  }

  test('a dying character can roll from here', () => {
    const onRoll = header('dying');
    fireEvent.click(rollButton()!);
    expect(onRoll).toHaveBeenCalledWith(11);
  });

  test('a stable one cannot', () => {
    header('stable');
    expect(rollButton()).toBeNull();
  });

  test('nor can one whose roll is running, or during an outage', () => {
    header('dying', { isDeathSaveBusy: (id) => id === 11 });
    expect(rollButton()!.disabled).toBe(true);
    cleanup();
    header('dying', { syncBlocked: true });
    expect(rollButton()!.disabled).toBe(true);
  });
});

test('the combat log sets a death save apart from other rolls', () => {
  const event = (id: number, detail: string) =>
    EncounterEvent.parse({ id, encounterId: 1, round: 1, type: 'roll', actor: 'Aria', target: 'Aria', detail, createdAt: '2026-01-01T00:00:00.000Z' });
  render(<CombatLog events={[event(1, 'Initiative 12'), event(2, 'death save d20 roll 14: Success (1/3)')]} />);
  const marked = [...document.querySelectorAll('.cf-combat-log-death-save')];
  expect(marked).toHaveLength(1);
  expect(marked[0].textContent).toContain('14');
});
