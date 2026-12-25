/** The hit points of a monster saved to the campaign library (issue #2080). */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { defaultCombatantStatblock } from '@campfire/schema';
import '../../src/i18n';
import { AddCombatantPanel } from '../../src/features/encounters/combat/AddCombatantPanel';
import { CombatantStatblockEditor } from '../../src/features/encounters/CombatantStatblockEditor';
import { stubServer } from './support/fight';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('hit points of a library monster', () => {
  test('saving a typed monster to the library keeps the hit points that were typed', async () => {
    const server = stubServer({});
    render(
      <AddCombatantPanel
        encounterId={1}
        campaignId={7}
        characters={[]}
        existingCombatantCharacterIds={new Set()}
        rulePack="dnd5e"
        onAdded={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText('Ashen cultist'), { target: { value: 'Cave troll' } });
    fireEvent.change(screen.getByPlaceholderText('22'), { target: { value: '84' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save to library' }));

    await waitFor(() => expect(server.to('POST', '/campaigns/7/library/monsters')).toHaveLength(1));
    expect(server.to('POST', '/campaigns/7/library/monsters')[0]?.body).toMatchObject({ name: 'Cave troll', statblock: { hp: 84 } });
  });

  test('clearing Max HP in the statblock means unknown, not the old number', () => {
    const onChange = vi.fn();
    render(<CombatantStatblockEditor value={{ ...defaultCombatantStatblock(), hp: 30 }} onChange={onChange} ruleSystem="dnd5e" />);
    fireEvent.change(screen.getByLabelText(/^Max HP/), { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ hp: null }));
  });
});
