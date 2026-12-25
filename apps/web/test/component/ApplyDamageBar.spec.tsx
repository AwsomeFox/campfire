/**
 * The bar that puts a damage roll on its targets: who an area reaches (#626), and that the
 * keyboard gets to it (#476). Replaced checks of the source text (#2327).
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { AoeTemplate, Combatant } from '@campfire/schema';
import '../../src/i18n';
import { ApplyDamageBar, type ApplyDamageBarProps } from '../../src/features/encounters/map/BattleMap';
import { installBrowserStubs } from './support/browserStubs';

const target = (id: number, name: string, tokenX: number) =>
  Combatant.parse({
    id,
    encounterId: 1,
    kind: 'monster',
    name,
    initiative: 1,
    hpCurrent: 10,
    hpMax: 10,
    conditions: [],
    sortOrder: id,
    tokenX,
    tokenY: 50,
    turnState: { used: {}, movementUsedFt: 0, concentration: null, pendingConcentrationChecks: [], delaying: false, readied: null },
  });

function bar(props: Partial<ApplyDamageBarProps> = {}) {
  const calls = { onApply: vi.fn(), onApplyToAll: vi.fn(), onDismiss: vi.fn() };
  render(
    <ApplyDamageBar
      amount={12}
      label="Fireball"
      ruleSystem="dnd5e"
      targets={[target(1, 'Near', 50), target(2, 'Edge', 60), target(3, 'Far', 5)]}
      aoeTemplates={[
        AoeTemplate.parse({ id: 'fire', shape: 'circle', x: 50, y: 50, sizeFt: 10 }),
        AoeTemplate.parse({ id: 'empty', shape: 'circle', x: 95, y: 95, sizeFt: 5 }),
      ]}
      aoeHitContext={{ gridSize: 10, gridScale: 5 }}
      {...calls}
      {...props}
    />,
  );
  return calls;
}

beforeAll(installBrowserStubs);
afterEach(cleanup);

describe('ApplyDamageBar', () => {
  test('an area gives its damage to those inside it, halved for who made the save', () => {
    const { onApplyToAll } = bar();
    fireEvent.change(screen.getByTestId('aoe-save-outcome-fire-2'), { target: { value: 'half' } });
    fireEvent.click(screen.getByTestId('apply-damage-aoe-fire'));
    expect(onApplyToAll).toHaveBeenCalledTimes(1);
    const [applications, delta] = onApplyToAll.mock.calls[0]!;
    expect(delta).toBe(-12);
    expect(applications.map((a: { combatantId: number }) => a.combatantId)).toEqual([1, 2]);
    expect(applications[0].damage.saveOutcome).toBeUndefined();
    expect(applications[1].damage.saveOutcome).toBe('half');
    expect(screen.queryByTestId('aoe-save-outcome-fire-3')).toBeNull();
  });

  test('an area with nobody in it cannot be applied', () => {
    bar();
    expect(screen.getByTestId<HTMLButtonElement>('apply-damage-aoe-empty').disabled).toBe(true);
  });

  test('can be closed by a button that says what it closes', () => {
    const { onDismiss } = bar();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss apply 12 Fireball bar' }));
    expect(onDismiss).toHaveBeenCalled();
  });

  test('keeps asking for the keyboard until a panel that was closed has opened', async () => {
    const focus = HTMLElement.prototype.focus;
    let refusals = 3;
    // A browser refuses focus inside a hidden panel.
    HTMLElement.prototype.focus = function refuseAtFirst(options) {
      if (refusals-- <= 0) focus.call(this, options);
    };
    try {
      bar();
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('apply-damage-bar')));
    } finally {
      HTMLElement.prototype.focus = focus;
    }
  });
});
