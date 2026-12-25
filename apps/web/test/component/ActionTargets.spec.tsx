/**
 * Issue #2308: an area action (`targets.count` 0) offers its targets like an attack does, and says
 * that nobody will be affected before it is spent on nobody. An action without known consequences
 * says that the DM must read its text. Covers the panel for one creature and
 * the one that runs an action for a group.
 */
import { useState } from 'react';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ActionSpec, type Combatant } from '@campfire/schema';
import i18n from '../../src/i18n';

const { getMock, postMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn() }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get: getMock, post: postMock } };
});

import { ActionUsePanel } from '../../src/features/encounters/ActionUseFlow';
import { GroupActionRunner } from '../../src/features/encounters/GroupActionRunner';

const breath = ActionSpec.parse({
  mode: 'save',
  save: { ability: 'DEX', dc: { kind: 'fixed', dc: 13 } },
  targets: { count: 0, allow: 'enemy' },
  outcomes: { failure: { damage: [{ formula: '4d6', type: 'fire' }] }, success: { halfDamage: true } },
});
const bite = ActionSpec.parse({ mode: 'attack', attack: { bonus: '+5' }, targets: { count: 1, allow: 'enemy' } });
const gaze = ActionSpec.parse({ mode: 'save', save: { ability: 'WIS', dc: { kind: 'fixed', dc: 18 } }, targets: { count: 0, allow: 'enemy' } });
const combatants = [
  { id: 1, kind: 'monster', name: 'Drake A', hpCurrent: 9 },
  { id: 2, kind: 'monster', name: 'Drake B', hpCurrent: 9 },
  { id: 3, kind: 'character', name: 'Nyx', characterId: 30, hpCurrent: 9 },
  { id: 4, kind: 'character', name: 'Bram', characterId: 40, hpCurrent: 9 },
] as unknown as Combatant[];

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  postMock.mockResolvedValue({
    resolution: { playerSummary: 'done', targets: [] },
    applied: false, canApply: true, policy: 'automatic', undoToken: null, chainId: 'c1', systemMathSupported: true,
  });
});
afterEach(async () => {
  cleanup();
  vi.clearAllMocks();
  await i18n.changeLanguage('en');
});

const withQueries = (ui: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

function UsePanel({ spec }: { spec: ActionSpec }) {
  const [targetIds, setTargetIds] = useState<number[]>([]);
  return (
    <ActionUsePanel
      encounterId={1} actorCombatantId={1} actorName="Drake A" actionIndex={0} actionName="Fire Breath" actionToken={1}
      spec={spec} combatants={combatants} targetIds={targetIds} isDm
      onToggleTarget={(id) => setTargetIds((ids) => (ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id]))}
      onDismiss={vi.fn()} onApplied={vi.fn()} onError={vi.fn()} onPreview={vi.fn()} onPreviewStart={vi.fn()} onPreviewError={vi.fn()} onBackToTargets={vi.fn()}
    />
  );
}
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const preview = () => screen.getByTestId('action-use-preview') as HTMLButtonElement;

describe('one creature uses a save action', () => {
  test('every chosen target goes to the server', async () => {
    withQueries(<UsePanel spec={breath} />);
    const targets = within(screen.getByTestId('action-use-targets')).getAllByRole('button');
    expect(targets.map((b) => b.textContent)).toEqual(['Nyx', 'Bram']);
    press('Nyx');
    press('Bram');
    expect(screen.queryByTestId('action-use-nobody')).toBeNull();
    fireEvent.click(preview());
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock.mock.calls[0][1]).toMatchObject({ targetIds: [3, 4], commit: false });
  });

  test('with nobody chosen it says so, also beside Apply', async () => {
    withQueries(<UsePanel spec={breath} />);
    const words = 'Nobody is chosen. The action will be used, but nobody will be affected.';
    expect(screen.getByTestId('action-use-nobody').textContent).toBe(words);
    fireEvent.click(preview());
    await screen.findByTestId('action-use-apply');
    expect(screen.getByTestId('action-use-nobody').textContent).toBe(words);
  });

  test('an attack still needs its target', () => {
    withQueries(<UsePanel spec={bite} />);
    expect(preview().disabled).toBe(true);
    expect(screen.queryByTestId('action-use-nobody')).toBeNull();
  });

  test('an action without known consequences says so, also beside Apply', async () => {
    withQueries(<UsePanel spec={gaze} />);
    const words = 'This action has no automatic effect. The DM must read its text and decide what happens.';
    expect(screen.getByTestId('action-use-no-effect').textContent).toBe(words);
    press('Nyx');
    fireEvent.click(preview());
    await screen.findByTestId('action-use-apply');
    expect(screen.getByTestId('action-use-no-effect').textContent).toBe(words);
    await i18n.changeLanguage('ar');
    await waitFor(() => expect(screen.getByTestId('action-use-no-effect').textContent).toContain('ليس لهذا الإجراء أي تأثير تلقائي.'));
  });

  test('an action with consequences does not', () => {
    withQueries(<UsePanel spec={breath} />);
    expect(screen.queryByTestId('action-use-no-effect')).toBeNull();
  });
});

describe('a group uses a save action', () => {
  const roll = () => screen.getByTestId('group-action-roll') as HTMLButtonElement;
  async function openGroup(spec: ActionSpec) {
    const row = { name: 'Fire Breath', toHit: '', damage: '4d6' };
    getMock.mockResolvedValue([{ ...row, index: 5, resolvable: true, spec }]);
    withQueries(
      <GroupActionRunner
        encounterId={1} actorCombatantId={1} actorName="Drake A" actionIndex={0} actionName="Fire Breath"
        spec={spec} sourceAction={row} combatants={combatants} onDismiss={vi.fn()}
      />,
    );
    await screen.findByRole('button', { name: 'Drake B' });
  }

  test('shared targets go with every creature', async () => {
    await openGroup(breath);
    press('Nyx');
    press('Bram');
    expect(screen.queryByTestId('group-action-nobody')).toBeNull();
    fireEvent.click(roll());
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    expect(postMock.mock.calls.map(([, body]) => [body.actorCombatantId, body.targetIds])).toEqual([[1, [3, 4]], [2, [3, 4]]]);
  });

  test('it names the creatures that have no target', async () => {
    await openGroup(breath);
    expect(screen.getByTestId('group-action-nobody').textContent).toContain('No target is chosen for Drake A and Drake B.');
    press('Target individually');
    fireEvent.click(within(screen.getByTestId('group-action-per-actor-targets')).getAllByRole('button', { name: 'Nyx' })[0]);
    expect(screen.getByTestId('group-action-nobody').textContent).toContain('No target is chosen for Drake B.');
    await i18n.changeLanguage('ar');
    await waitFor(() => expect(screen.getByTestId('group-action-nobody').textContent).toContain('لم يتم اختيار أي هدف لـ Drake B.'));
  });

  test('it names the creatures whose action has no known consequences, before and after the rolls', async () => {
    await openGroup(gaze);
    const words = 'The action has no automatic effect for Drake A and Drake B.';
    expect(screen.getByTestId('group-action-no-effect').textContent).toContain(words);
    press('Nyx');
    fireEvent.click(roll());
    await screen.findByTestId('group-action-results');
    expect(screen.getByTestId('group-action-no-effect').textContent).toContain(words);
    await i18n.changeLanguage('ar');
    await waitFor(() => expect(screen.getByTestId('group-action-no-effect').textContent).toContain('أي تأثير تلقائي لدى Drake A وDrake B.'));
  });

  test('an attack still needs a target for everyone', async () => {
    await openGroup(bite);
    expect(roll().disabled).toBe(true);
    expect(screen.queryByTestId('group-action-nobody')).toBeNull();
    press('Nyx');
    expect(roll().disabled).toBe(false);
  });
});
