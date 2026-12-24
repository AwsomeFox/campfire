/** "Copy into my library" on the compendium reader (issue #2229). */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import '../../src/i18n';

const { getMock, postMock, campaign } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn(), campaign: { id: 7, ruleSystem: 'open5e-srd' } }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get: getMock, post: postMock } };
});
vi.mock('../../src/app/CampaignContext', () => ({ useCampaign: () => campaign }));
vi.mock('../../src/app/CampaignAccessContext', () => ({ useCampaignAccess: () => ({ isDm: true, canDmWrite: true, canPlayerWrite: true }) }));
vi.mock('../../src/app/auth', () => ({ useAuth: () => ({ me: { user: { id: 1 } } }) }));

import ReaderPage from '../../src/features/compendium/ReaderPage';

const entry = (type: string) => ({
  id: 42, packId: 1, campaignId: null, slug: 'x', name: 'Giant Fly', type, summary: '', body: '', dataJson: '{"armorClass":11}',
  source: '', license: '', attribution: '', author: '', sourceUrl: '', iconSlug: '', rightsStatus: 'open_licensed', createdAt: '', updatedAt: '',
});

function open(type: string, packs: object[] = []) {
  getMock.mockImplementation((url: string) => Promise.resolve(url.endsWith('/rules/packs') ? packs : entry(type)));
  render(
    <MemoryRouter initialEntries={['/c/7/compendium/42']}>
      <Routes><Route path="/c/:campaignId/compendium/:entryId" element={<ReaderPage />} /></Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => { getMock.mockReset(); postMock.mockReset(); campaign.ruleSystem = 'open5e-srd'; });
afterEach(() => cleanup());

describe('Copy into my library', () => {
  test('sends only the entry id and shows what was not copied', async () => {
    postMock.mockResolvedValue({
      id: 9, name: 'Giant Fly', statblock: {},
      notCopied: [{ field: 'speed', reason: 'unsupported' }, { field: 'hitPoints', reason: 'missing' }, { field: 'action: Rant', reason: 'shortened' }, { field: 'armorClass', reason: 'unstorable', value: '-8' }, { field: 'action: Shortsword', reason: 'rollByHand' }],
    });
    open('monster');
    fireEvent.click(await screen.findByRole('button', { name: 'Copy into my library' }));
    const status = await screen.findByRole('status');
    expect(postMock).toHaveBeenCalledWith('/api/v1/campaigns/7/library/monsters', { name: 'Giant Fly', sourceRuleEntryId: 42 });
    expect(status.textContent).toContain('Giant Fly is now in your campaign library.');
    expect(status.textContent).toContain('left blank: Hit Points');
    expect(status.textContent).toContain("can't hold the value, so left blank: Armor Class (-8)");
    expect(status.textContent).toContain('Only partly copied: Rant');
    expect(status.textContent).toContain("Roll the damage by hand from the action's text: Shortsword");
    expect(status.textContent).toContain('look them up here: Speed');
  });

  test("explains itself instead of copying from another game's pack", async () => {
    open('monster', [{ id: 1, slug: 'pf2e-srd', name: 'Pathfinder 2e', extendsPackSlug: null }]);
    expect(await screen.findByText(/Pathfinder 2e is not part of this campaign's rule system/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy into my library' })).toBeNull();
  });

  test('says to choose a rule system when the campaign has none', async () => {
    campaign.ruleSystem = '';
    open('monster', [{ id: 1, slug: 'open5e-srd', name: 'Open5e SRD', extendsPackSlug: null }]);
    expect(await screen.findByText(/first choose a rule system/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy into my library' })).toBeNull();
  });

  test("is offered for the campaign's own pack", async () => {
    open('monster', [{ id: 1, slug: 'open5e-srd', name: 'Open5e SRD', extendsPackSlug: null }]);
    expect(await screen.findByRole('button', { name: 'Copy into my library' })).toBeTruthy();
  });

  test.each(['spell', 'item'])('is not offered on a %s', async (type) => {
    open(type);
    await screen.findByRole('heading', { name: 'Giant Fly' });
    expect(screen.queryByRole('button', { name: 'Copy into my library' })).toBeNull();
  });
});
