/** Using an action: what is asked of the server, and what may be pressed when. */
import { act, screen, fireEvent, cleanup } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { ActionResolveResult } from '@campfire/schema';
import i18n from '../../src/i18n';
import { ActionUsePanel } from '../../src/features/encounters/ActionUseFlow';
import { attackSpec, combatant, installBrowserStubs, refusesClicks, renderInApp, stubServer } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await act(async () => { await i18n.changeLanguage('en'); });
});

const spec = attackSpec();

function preview(overrides: Partial<ActionResolveResult> = {}): ActionResolveResult {
  return {
    resolution: {
      actorCombatantId: 11, actorName: 'Aria', actionName: 'Longsword', mode: 'attack',
      playerSummary: 'Aria attacks.', dmSummary: '', targets: [], costSlot: 'action', costCount: 1,
      usesSpent: 0, spellLevelSpent: 0, startsConcentration: false,
    },
    applied: false,
    canApply: true,
    policy: 'automatic',
    undoToken: null,
    chainId: 'chain-1',
    systemMathSupported: true,
    mathProfile: null,
    ...overrides,
  };
}

async function openPreview(result: ActionResolveResult, props: Partial<ComponentProps<typeof ActionUsePanel>> = {}) {
  const server = stubServer({ 'POST /encounters/1/actions/resolve': () => result });
  renderInApp(
    <ActionUsePanel
      encounterId={1}
      actorCombatantId={11}
      actorName="Aria"
      actionIndex={2}
      actionName="Longsword"
      actionToken={1}
      spec={spec}
      combatants={[combatant({ id: 11, kind: 'character', name: 'Aria' }), combatant({ id: 12 })]}
      targetIds={[12]}
      onToggleTarget={vi.fn()}
      isDm={false}
      onDismiss={vi.fn()}
      onApplied={vi.fn()}
      onError={vi.fn()}
      onPreview={vi.fn()}
      onPreviewStart={vi.fn()}
      onPreviewError={vi.fn()}
      onBackToTargets={vi.fn()}
      {...props}
    />,
  );
  fireEvent.click(screen.getByTestId('action-use-preview'));
  await screen.findByTestId('action-use-preview-text');
  return server;
}

const quickRoll = () => screen.getByRole('button', { name: /to-hit/ });

describe('ActionUsePanel', () => {
  test('names the exact action it was opened for, so that a changed list cannot swap it', async () => {
    const server = await openPreview(preview());
    expect(server.to('POST', '/encounters/1/actions/resolve')[0].body).toMatchObject({
      actorCombatantId: 11, actionIndex: 2, actionName: 'Longsword', expectedSpec: spec, targetIds: [12], commit: false,
    });
  });

  test('a safety pause blocks Apply with its reason, but not the quick rolls', async () => {
    const server = await openPreview(preview(), { applyGateReason: 'The table is paused.' });
    const apply = screen.getByTestId('action-use-apply');
    expect(refusesClicks(apply)).toBe(true);
    expect(screen.getByText('The table is paused.')).toBeTruthy();
    fireEvent.click(apply);
    expect(server.to('POST', '/encounters/1/actions/apply')).toHaveLength(0);
    expect(refusesClicks(quickRoll())).toBe(false);
  });

  test('a lost connection blocks both', async () => {
    await openPreview(preview(), { applyDisabled: true });
    expect(refusesClicks(screen.getByTestId('action-use-apply'))).toBe(true);
    expect(refusesClicks(quickRoll())).toBe(true);
  });

  test('says when the maths was not checked for this system, without claiming 5e rules', async () => {
    await openPreview(preview({ systemMathSupported: false }));
    const english = screen.getByTestId('action-use-system-math-notice').textContent!;
    expect(english).toMatch(/hasn't been audited for your system/);
    expect(english).not.toMatch(/5e|d20/i);

    await act(async () => { await i18n.changeLanguage('ar'); });
    expect(screen.getByTestId('action-use-system-math-notice').textContent).toMatch(/[\u0600-\u06FF]/);
  });

  test('says nothing about it for a checked system', async () => {
    await openPreview(preview());
    expect(screen.queryByTestId('action-use-system-math-notice')).toBeNull();
  });
});
