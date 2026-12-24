/** Damage rules (type, half on a save, critical) exist only where the rule system has them. */
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { ApplyDamageBar, type ApplyDamageBarProps } from '../../src/features/encounters/map/BattleMap';
import { combatant, installBrowserStubs } from './support/fight';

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
