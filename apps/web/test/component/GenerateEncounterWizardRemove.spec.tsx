/** A creature is removed from a generated fight by a button that names it (#476). Replaced a check of the source text (#2327). */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { computeDnd5eEncounterDifficulty } from '@campfire/schema';
import '../../src/i18n';

const post = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, post, get: async () => [] } };
});

import { GenerateEncounterWizard } from '../../src/features/encounters/GenerateEncounterWizard';

const slot = (slotId: string, name: string) => ({ slotId, name, ruleEntryId: 1, entryType: 'monster', cr: 1, xp: 200, hpMax: 10, count: 1, pinned: false, seed: 1, source: 'pack', inspection: {} });

afterEach(cleanup);

test('the button names the creature that it removes', async () => {
  post.mockResolvedValue({
    roster: [slot('a', 'Goblin'), slot('b', 'Ogre')],
    plan: [],
    targetBand: 'medium',
    difficulty: computeDnd5eEncounterDifficulty({ partyLevels: [3], monsterChallengeRatings: [1, 1] }),
    party: [3],
    explanation: { status: 'ok', label: 'Medium', headline: '', detail: [], band: 'medium' },
    matchedBand: true,
    warnings: [],
    fallbacks: [],
    difficultySupport: 'native',
    seed: 1,
  });
  render(<MemoryRouter><GenerateEncounterWizard campaignId={1} onCancel={vi.fn()} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Preview roster' }));
  expect(await screen.findByRole('button', { name: 'Remove Goblin' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Remove Ogre' }));
  await waitFor(() => expect(post).toHaveBeenLastCalledWith(
    '/api/v1/campaigns/1/encounters/preview',
    expect.objectContaining({ tune: { op: 'remove-slot', slotId: 'b' } }),
  ));
});
