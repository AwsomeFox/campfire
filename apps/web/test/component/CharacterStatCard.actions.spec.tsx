/** The action list on a character's card in a fight comes from the server, with equipped items in it. */
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { Character, UsableAction } from '@campfire/schema';
import '../../src/i18n';
import { CharacterStatCard } from '../../src/components/CharacterStatCard';
import { attackSpec, installBrowserStubs, refusal, renderInApp, stubServer } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ACTIONS = 'GET /encounters/1/combatants/11/actions';

function character(actions: unknown[]): Character {
  return Character.parse({
    id: 7,
    campaignId: 1,
    name: 'Aria',
    actions,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
}

function renderCard(sheetActions: unknown[] = [{ name: 'Punch' }]) {
  const onUseAction = vi.fn();
  renderInApp(
    <CharacterStatCard
      character={character(sheetActions)}
      ruleSystem="dnd5e"
      defaultOpen
      campaignId={1}
      encounterId={1}
      combatantId={11}
      onUseAction={onUseAction}
    />,
  );
  return onUseAction;
}

describe('actions on the character card', () => {
  test('an equipped item adds its action, and Use sends that row as the server numbered it', async () => {
    const spec = attackSpec();
    stubServer({
      [ACTIONS]: () => [
        UsableAction.parse({ index: 0, name: 'Punch', resolvable: false }),
        UsableAction.parse({ index: 4, name: 'Longsword', resolvable: true, spec, source: 'equipped: Longsword' }),
      ],
    });
    const onUseAction = renderCard();

    expect((await screen.findByTestId('action-source-tag')).textContent).toBe('equipped: Longsword');
    fireEvent.click(screen.getByTestId('action-use-control'));
    expect(onUseAction).toHaveBeenCalledWith(4, 'Longsword', spec);
  });

  test('a failed load says that actions may be missing, also when the sheet has none', async () => {
    stubServer({ [ACTIONS]: () => refusal(500) });
    renderCard([]);
    expect(await screen.findByTestId('character-stat-actions-error')).toBeTruthy();
    expect(screen.queryByTestId('character-stat-actions')).toBeNull();
  });
});
