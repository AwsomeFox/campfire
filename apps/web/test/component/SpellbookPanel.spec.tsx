/** Casting from the spellbook: each spell has exactly one way to be paid for. */
import { screen, fireEvent, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ActionSpec } from '@campfire/schema';
import '../../src/i18n';
import { SpellbookPanel, type SpellItem } from '../../src/features/encounters/SpellbookPanel';
import { attackSpec } from './support/fight';

afterEach(cleanup);

const SLOTS = { '1': { max: 2, used: 0 }, '2': { max: 1, used: 0 } };
const descriptive = ActionSpec.parse({ mode: 'none', cost: { slot: 'bonus', count: 1 } });

function open(spell: SpellItem, withResolver = true, activeConcentration: string | null = null) {
  const onUpdateSlot = vi.fn();
  const onUseActionRequested = vi.fn();
  render(
    <SpellbookPanel
      spells={[spell]}
      spellSlots={SLOTS}
      activeConcentration={activeConcentration}
      onUpdateSlot={onUpdateSlot}
      onUseActionRequested={withResolver ? onUseActionRequested : undefined}
    />,
  );
  return { onUpdateSlot, onUseActionRequested, cast: screen.getByTestId('cast-spell-s') as HTMLButtonElement };
}

describe('SpellbookPanel casting', () => {
  test('a spell the server resolves goes to the resolver, which spends the slot itself', () => {
    const spec = attackSpec({ uses: { spellLevel: 1 } });
    const { onUpdateSlot, onUseActionRequested, cast } = open({ id: 's', name: 'Fire Ray', level: 1, spec, actionIndex: 3 });
    fireEvent.click(cast);
    expect(onUseActionRequested).toHaveBeenCalledWith(3, 'Fire Ray', spec);
    expect(onUpdateSlot).not.toHaveBeenCalled();
  });

  test('such a spell cannot be cast while there is nothing to resolve it', () => {
    const { onUpdateSlot, cast } = open({ id: 's', name: 'Fire Ray', level: 1, spec: attackSpec(), actionIndex: 3 }, false);
    expect(cast.disabled).toBe(true);
    fireEvent.click(cast);
    expect(onUpdateSlot).not.toHaveBeenCalled();
  });

  test('any other spell spends its slot, together with its action and concentration', () => {
    const { onUpdateSlot, cast } = open({ id: 's', name: 'Bless', level: 1, spec: descriptive, isConcentration: true });
    fireEvent.click(cast);
    expect(onUpdateSlot).toHaveBeenCalledWith(1, 1, { costSlot: 'bonus', concentrationName: 'Bless' });
  });

  test('a higher slot can be chosen for it', () => {
    const { onUpdateSlot } = open({ id: 's', name: 'Bless', level: 1, spec: descriptive });
    fireEvent.click(screen.getByTestId('upcast-spell-s'));
    fireEvent.click(screen.getByTestId('upcast-option-2'));
    expect(onUpdateSlot).toHaveBeenCalledWith(2, 1, { costSlot: 'bonus', concentrationName: undefined });
  });

  test('a cantrip spends no slot but still uses the action', () => {
    const { onUpdateSlot, cast } = open({ id: 's', name: 'Guidance', level: 0, spec: descriptive });
    fireEvent.click(cast);
    expect(onUpdateSlot).toHaveBeenCalledWith(undefined, 0, { costSlot: 'bonus', concentrationName: undefined });
  });
});

describe('SpellbookPanel while the caster already concentrates on Haste', () => {
  const bless: SpellItem = { id: 's', name: 'Bless', level: 1, spec: descriptive, isConcentration: true };
  const question = () => screen.queryByRole('dialog');

  test('another concentration spell is cast only after the caster agrees to end it', () => {
    const { onUpdateSlot, cast } = open(bless, true, 'Haste');
    fireEvent.click(cast);
    expect(question()?.textContent).toMatch(/concentrating on Haste.*Casting Bless will break/s);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(question()).toBeNull();
    expect(onUpdateSlot).not.toHaveBeenCalled();

    fireEvent.click(cast);
    expect(onUpdateSlot).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Replace Concentration/ }));
    expect(question()).toBeNull();
    expect(onUpdateSlot.mock.calls).toEqual([[1, 1, { costSlot: 'bonus', concentrationName: 'Bless' }]]);
  });

  test('the higher slot chosen before the question is the one that is spent', () => {
    const { onUpdateSlot } = open(bless, true, 'Haste');
    fireEvent.click(screen.getByTestId('upcast-spell-s'));
    fireEvent.click(screen.getByTestId('upcast-option-2'));
    expect(onUpdateSlot).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Replace Concentration/ }));
    expect(onUpdateSlot.mock.calls).toEqual([[2, 1, { costSlot: 'bonus', concentrationName: 'Bless' }]]);
  });

  test.each<[string, SpellItem]>([
    ['a spell without concentration', { ...bless, isConcentration: false }],
    ['the same spell again', { ...bless, name: 'Haste' }],
  ])('%s is cast without a question', (_name, spell) => {
    const { onUpdateSlot, cast } = open(spell, true, 'Haste');
    fireEvent.click(cast);
    expect(question()).toBeNull();
    expect(onUpdateSlot).toHaveBeenCalledTimes(1);
  });
});
