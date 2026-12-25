/** Who may press what in the turn panel, and what the panel says about it. */
import { screen, fireEvent, cleanup } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import type { ComponentProps } from 'react';
import '../../src/i18n';
import { TurnWorkspace } from '../../src/features/encounters/TurnWorkspace';
import { attackSpec, installBrowserStubs, refusesClicks, renderInApp, stubServer, turnWorkspace } from './support/fight';

const DM_CONTROLS = 'The DM controls turn order — wait for them to end your turn.';
const PAUSED = /table has called a safety pause/;
const RECONNECTING = 'Paused while reconnecting to live updates.';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function panel(props: Partial<ComponentProps<typeof TurnWorkspace>> = {}) {
  return <TurnWorkspace encounterId={1} turn={turnWorkspace()} isDm={false} ruleSystem="dnd5e" {...props} />;
}

const endTurn = () => screen.getByTestId('workspace-end-turn');
const useAction = () => screen.getByRole('button', { name: 'Use' });

describe('End turn when the DM controls the turns', () => {
  test('the player sees why, cannot press it, and keeps the action slots', () => {
    const onEndTurn = vi.fn();
    renderInApp(panel({ turn: turnWorkspace({ canEndTurn: false, dmControlsTurns: true }), onEndTurn }));

    // Exactly one copy, on the screen, and tied to the button.
    const line = screen.getByText(DM_CONTROLS);
    expect(endTurn().getAttribute('aria-describedby')).toBe(line.id);
    expect(endTurn().hasAttribute('disabled')).toBe(true);
    fireEvent.click(endTurn());
    expect(onEndTurn).not.toHaveBeenCalled();
    expect(refusesClicks(useAction())).toBe(false);
  });

  test('a safety pause is explained too, without hiding the standing line', () => {
    renderInApp(panel({ turn: turnWorkspace({ canEndTurn: false, dmControlsTurns: true }), safetyHoldActive: true }));
    expect(screen.getByText(PAUSED)).toBeTruthy();
    expect(screen.getByText(DM_CONTROLS)).toBeTruthy();
  });

  test('somebody whose turn it is not gets no button', () => {
    renderInApp(panel({ turn: turnWorkspace({ isYourTurn: false, canEndTurn: false }), safetyHoldActive: true }));
    expect(screen.queryByTestId('workspace-end-turn')).toBeNull();
  });
});

describe('End turn while something blocks it', () => {
  test('a player may write to the own combatant during an outage, but not end the turn', () => {
    const onEndTurn = vi.fn();
    renderInApp(panel({ actionsDisabled: false, endTurnBlocked: true, onEndTurn }));
    expect(refusesClicks(useAction())).toBe(false);
    expect(refusesClicks(endTurn())).toBe(true);
    expect(screen.getByText(RECONNECTING)).toBeTruthy();
    fireEvent.click(endTurn());
    expect(onEndTurn).not.toHaveBeenCalled();
  });

  test('without its own flag, End turn follows the other controls', () => {
    renderInApp(panel({ actionsDisabled: true }));
    expect(refusesClicks(endTurn())).toBe(true);
  });

  test('the reason stays during another save, and goes away while the turn itself is ending', async () => {
    stubServer({ 'POST /encounters/1/combatants/11/turn-state': () => new Promise(() => {}) });
    const view = renderInApp(panel({ safetyHoldActive: true }));
    fireEvent.click(useAction());
    await vi.waitFor(() => expect(refusesClicks(useAction())).toBe(true));
    expect(screen.getByText(PAUSED)).toBeTruthy();

    view.rerenderInApp(panel({ safetyHoldActive: true, endTurnBusy: true }));
    expect(screen.queryByText(PAUSED)).toBeNull();
    expect(endTurn().hasAttribute('disabled')).toBe(true);
  });
});

describe('Spellbook button', () => {
  test('is absent without spells and without usable slots', () => {
    renderInApp(panel({ turn: turnWorkspace({ spellSlots: { '1': { max: 0, used: 0 } } }) }));
    expect(screen.queryByTestId('toggle-spellbook-btn')).toBeNull();
  });

  test('opens the spells and slots the server sent', () => {
    const spell = { name: 'Fire Ray', level: 1, castingSlot: 'action', concentration: false, actionIndex: 0, resolvable: true, spec: attackSpec() };
    renderInApp(panel({ turn: turnWorkspace({ spellSlots: { '1': { max: 2, used: 1 } }, spells: [spell] }) }));
    fireEvent.click(screen.getByTestId('toggle-spellbook-btn'));
    expect(screen.getByText('Fire Ray')).toBeTruthy();
    expect(screen.getByText('1/2')).toBeTruthy();
  });

  test('asks before a spell ends the concentration that the server reports', () => {
    const onUpdateSpellSlot = vi.fn();
    const spell = { name: 'Bless', level: 1, castingSlot: 'bonus', concentration: true, actionIndex: 0, resolvable: false, spec: null };
    const turn = turnWorkspace({ concentration: 'Haste', spellSlots: { '1': { max: 2, used: 0 } }, spells: [spell] });
    renderInApp(panel({ turn, onUpdateSpellSlot }));
    fireEvent.click(screen.getByTestId('toggle-spellbook-btn'));
    fireEvent.click(screen.getByTestId(/^cast-spell-/));
    expect(screen.queryByRole('dialog')?.textContent).toContain('concentrating on Haste');
    expect(onUpdateSpellSlot).not.toHaveBeenCalled();
  });
});
