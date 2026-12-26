/**
 * Every place where a player reads an item, spell or hazard shows its stats. The same generic
 * data reads as a creature to the Pathfinder and Starfinder adapters, so each place must go by
 * the type of the entry. What the list itself looks like is EntryFacts.spec.tsx. Replaced
 * checks of the source text (#2327).
 */
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { InventoryItem } from '@campfire/schema';
import '../../src/i18n';

const get = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get } };
});
vi.mock('../../src/app/CampaignContext', () => ({ useCampaign: () => ({ id: 7, ruleSystem: 'pf2e' }) }));
vi.mock('../../src/app/CampaignAccessContext', () => ({
  useCampaignAccess: () => ({ isDm: false, canDmWrite: false, canPlayerWrite: true }),
}));
vi.mock('../../src/app/auth', () => ({ useAuth: () => ({ me: { user: { id: 1 } } }) }));

import ReaderPage from '../../src/features/compendium/ReaderPage';
import { RulesLookupPanel } from '../../src/features/encounters/RulesLookupPanel';
import { CombatantStatblock } from '../../src/features/encounters/combat/CombatantStatblock';
import { CompendiumItemPickerModal, ItemRow } from '../../src/features/inventory/inventoryShared';

const STATS = JSON.stringify({ level: 3, price: '45 credits', damage: '1d6 P', traits: ['Analog'] });
const entry = (extra: Record<string, unknown> = {}) => ({
  id: 42, packId: 1, campaignId: null, slug: 'x', name: 'Autotarget Rifle', type: 'item', summary: '', body: '', dataJson: STATS,
  source: '', license: '', attribution: '', author: '', sourceUrl: '', iconSlug: '', rightsStatus: 'open_licensed', createdAt: '', updatedAt: '',
  ...extra,
});

function answerWith(shown: ReturnType<typeof entry>) {
  get.mockImplementation(async (url: string) => {
    if (url.includes('/homebrew/') || url.includes('/rules/entries/')) return shown;
    if (url.includes('/rules/search')) return { items: [shown] };
    return [];
  });
}

const show = (ui: ReactNode, path = '/') =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
const showReader = () =>
  show(<Routes><Route path="/c/:campaignId/compendium/:entryId" element={<ReaderPage />} /></Routes>, '/c/7/compendium/42');

async function expectStats() {
  expect((await screen.findByTestId('entry-facts')).textContent).toContain('45 credits');
  expect(screen.queryByText(/no (statblock )?details/i)).toBeNull();
}

beforeEach(() => {
  get.mockReset();
  answerWith(entry());
});
afterEach(cleanup);

describe('the stats of an entry that is not a creature', () => {
  test('in the compendium', async () => {
    showReader();
    await expectStats();
  });

  test('an entry with nothing in it says so', async () => {
    answerWith(entry({ dataJson: '' }));
    showReader();
    expect(await screen.findByText('No details available for this entry.')).toBeTruthy();
    expect(screen.queryByTestId('entry-facts')).toBeNull();
  });

  test('in the rules lookup of a fight', async () => {
    show(<RulesLookupPanel campaignId={7} ruleSystem="pf2e" />);
    fireEvent.click(screen.getByRole('button', { name: 'Expand rules quick lookup' }));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'rifle' } });
    fireEvent.click(await screen.findByRole('button', { name: /Autotarget Rifle/ }, { timeout: 3_000 }));
    await expectStats();
  });

  test('of a hazard that takes part in a fight', async () => {
    answerWith(entry({ type: 'hazard' }));
    show(<CombatantStatblock ruleEntryId={42} ruleSystem="pf2e" campaignId={7} />);
    fireEvent.click(screen.getByRole('button', { name: /Statblock/ }));
    await expectStats();
  });

  test('on an item in the inventory, as a list and not as raw data', async () => {
    const item = InventoryItem.parse({
      id: 1,
      campaignId: 7,
      ownerType: 'party',
      name: 'Autotarget Rifle',
      ruleEntryId: 42,
      compendiumState: 'linked',
      compendiumSnapshot: entry(),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    show(<ItemRow item={item} characters={[]} writableOwners={[]} editable={false} onChanged={vi.fn()} />);
    await expectStats();
    expect(document.body.textContent).not.toContain('"price"');
  });

  test('on the item that is about to be taken from the compendium', async () => {
    show(<CompendiumItemPickerModal campaignId={7} owners={[]} onClose={vi.fn()} onCreated={vi.fn()} />);
    const choice = await screen.findByRole('button', { name: /Autotarget Rifle.*Select/ });
    expect(choice.querySelector('button, a, [tabindex]')).toBeNull();
    expect(screen.queryByTestId('entry-facts')).toBeNull();
    fireEvent.click(choice);
    await expectStats();
  });
});
