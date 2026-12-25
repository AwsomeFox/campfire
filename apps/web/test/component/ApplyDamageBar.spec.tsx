/**
 * The bar that puts a damage roll on its targets: who an area reaches (#626), that the keyboard
 * gets to it (#476), and that damage rules (type, half on a save, critical) exist only where the
 * rule system has them. Replaced checks of the source text (#2327).
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { AoeTemplate, Combatant } from '@campfire/schema';
import '../../src/i18n';
import { ApplyDamageBar, type ApplyDamageBarProps } from '../../src/features/encounters/map/BattleMap';
import { installBrowserStubs } from './support/browserStubs';
import { combatant } from './support/fight';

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

function renderBar(overrides: Partial<ApplyDamageBarProps> = {}) {
  const onApply = vi.fn();
  render(
    <ApplyDamageBar
      amount={9} label="Longsword" diceTotal={6} ruleSystem="dnd5e" targets={[combatant()]}
      onApply={onApply} onApplyToAll={vi.fn()} onDismiss={vi.fn()} {...overrides}
    />,
  );
  return { onApply, apply: () => fireEvent.click(screen.getByRole('button', { name: /Goblin/ })) };
}

const critical = () => screen.getByRole('button', { name: /^Critical/ }) as HTMLButtonElement;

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

  test('sends the chosen damage rules with the damage', () => {
    const { onApply, apply } = renderBar();
    fireEvent.change(screen.getByLabelText('Save outcome'), { target: { value: 'half' } });
    fireEvent.click(critical());
    apply();
    expect(onApply).toHaveBeenCalledWith(101, -9, expect.objectContaining({ saveOutcome: 'half', isCrit: true, damageDice: 6 }));
  });

  test('has no critical without a breakdown of the dice', () => {
    renderBar({ diceTotal: undefined });
    expect(critical().disabled).toBe(true);
  });

  test('healing carries no damage rules', () => {
    const { onApply, apply } = renderBar();
    fireEvent.click(critical());
    fireEvent.click(screen.getByRole('button', { name: 'Heal' }));
    expect(screen.queryByLabelText('Damage modifiers')).toBeNull();
    apply();
    expect(onApply).toHaveBeenCalledWith(101, 9, {});
  });

  test('a system without these rules shows none and sends none', () => {
    const { onApply, apply } = renderBar({ ruleSystem: 'open-legend' });
    expect(screen.queryByLabelText('Damage modifiers')).toBeNull();
    apply();
    expect(onApply).toHaveBeenCalledWith(101, -9, {});
  });
});
