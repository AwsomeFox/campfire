/**
 * The monster search names every rule pack in a parameter of its own (issue #1898): a pack's
 * name may contain a comma, so one comma-separated list would be read as other packs.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { RulePack } from '@campfire/schema';
import '../../src/i18n';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn(async (path: string): Promise<unknown> => (path.includes('/rules/search?') ? { items: [] } : [])) }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get: getMock } };
});

import { AddCombatantPanel } from '../../src/features/encounters/combat/AddCombatantPanel';

afterEach(cleanup);

test('the monster search asks for each fitting pack separately', async () => {
  const pack = (slug: string, extendsPackSlug: string | null) => ({ slug, name: slug, extendsPackSlug }) as unknown as RulePack;
  render(
    <AddCombatantPanel
      encounterId={1}
      campaignId={7}
      characters={[]}
      existingCombatantCharacterIds={new Set()}
      rulePack="dnd5e"
      enabledPackSlugs={['bestiary,extra', 'starfinder-1e']}
      installedPacks={[pack('bestiary,extra', 'dnd5e'), pack('starfinder-1e', null)]}
      onAdded={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole('tab', { name: 'Compendium' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Search monsters and hazards in the compendium' }), {
    target: { value: 'goblin' },
  });

  const searches = () => getMock.mock.calls.map(([path]) => path).filter((path) => path.includes('/rules/search?'));
  await waitFor(() => expect(searches()).toHaveLength(2));
  for (const path of searches()) {
    expect(new URLSearchParams(path.split('?')[1]).getAll('pack')).toEqual(['dnd5e', 'bestiary,extra']);
  }
});
