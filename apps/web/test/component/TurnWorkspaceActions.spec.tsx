/** The bar with the standard actions, and the death save of whoever has the turn (issues #1852, #424). */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { TurnWorkspace as Turn } from '@campfire/schema';
import '../../src/i18n';

const { postMock } = vi.hoisted(() => ({ postMock: vi.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({})) }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get: vi.fn(async () => []), post: postMock } };
});

import { TurnWorkspace } from '../../src/features/encounters/TurnWorkspace';

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  cleanup();
  postMock.mockClear();
});

function openTurn(options: { used?: number; dying?: boolean } = {}, props: Partial<Parameters<typeof TurnWorkspace>[0]> = {}) {
  const turn: Turn = {
    encounterId: 1,
    status: 'running',
    round: 1,
    current: {
      combatantId: 4,
      name: 'Boris',
      kind: 'character',
      characterId: 12,
      ownerUserId: 'me',
      deathState: options.dying ? 'dying' : 'none',
      deathSaveSuccesses: 0,
      deathSaveFailures: 0,
    },
    next: null,
    nextIsLair: false,
    isYourTurn: true,
    canEndTurn: true,
    canUndoTurn: false,
    dmControlsTurns: false,
    requireDmTurnConfirmation: false,
    actionEconomy: [{ key: 'action', label: 'Action', help: '', kind: 'action', max: 1, used: options.used ?? 0, resetsAt: 'turn' }],
    movement: null,
    reactionAvailable: true,
    concentration: null,
    activeEffects: [],
    suggestedActions: [],
    startPrompts: [],
    endPrompts: [],
    spellSlots: null,
    spells: [],
  };
  const onRollDeathSave = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <TurnWorkspace encounterId={1} turn={turn} isDm={false} ruleSystem="dnd5e" onRollDeathSave={onRollDeathSave} {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { onRollDeathSave };
}

describe('standard actions', () => {
  const NAMES = ['Attack', 'Dash', 'Dodge', 'Disengage', 'Help', 'Hide', 'Ready', 'Search', 'Use Object'];
  const buttons = () => {
    const bar = within(screen.getByTestId('standard-actions-bar'));
    return NAMES.map((name) => bar.getByRole('button', { name }) as HTMLButtonElement);
  };

  test('each has a name a screen reader can say, and using one spends the action', async () => {
    openTurn();
    expect(buttons().every((button) => !button.disabled)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Dash' }));
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/api/v1/encounters/1/combatants/4/turn-state', { useSlot: 'action' }),
    );
  });

  test('none can be used once the action is spent', () => {
    openTurn({ used: 1 });
    expect(buttons().every((button) => button.disabled)).toBe(true);
  });
});

describe('the death save of whoever has the turn', () => {
  const roll = () => screen.getByRole('button', { name: 'Roll a death save for Boris' }) as HTMLButtonElement;

  test('is asked for that combatant', () => {
    const { onRollDeathSave } = openTurn({ dying: true });
    fireEvent.click(roll());
    expect(onRollDeathSave).toHaveBeenCalledWith({ id: 4, name: 'Boris' });
  });

  test('waits while the answer for this combatant is open, not while another one waits', () => {
    openTurn({ dying: true }, { isCombatantPending: (id) => id === 4 });
    expect(roll().disabled).toBe(true);
    cleanup();
    openTurn({ dying: true }, { isCombatantPending: (id) => id === 5 });
    expect(roll().disabled).toBe(false);
  });
});
