/**
 * A temporary DM may not let people in, make someone a DM or take a copy of the campaign along. The pages say so
 * instead of offering buttons that the server refuses.
 */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { CampaignAccessProvider } from '../../src/app/CampaignAccessContext';
import { CampaignProvider } from '../../src/app/CampaignContext';
import { BackupCard } from '../../src/features/admin/BackupCard';
import MembersPage from '../../src/features/admin/MembersPage';
import CampaignSettingsPage from '../../src/features/settings/CampaignSettingsPage';
import { AT, refuse, renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';
import { campaign } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const suspended = campaign({ publicInvitesEnabled: false });
const invite = {
  id: 7, campaignId: 1, code: 'abc', role: 'player', createdByUserId: 2, expiresAt: '2099-01-01T00:00:00.000Z',
  maxUses: null, useCount: 0, createdAt: AT, updatedAt: AT,
};
const seat = (id: number, role: string) => ({
  id, campaignId: 1, userId: id, role, characterId: null, aiExternalUseConsent: false, primaryOwner: false,
  interactiveGuest: false, username: `user${id}`, displayName: '', disabled: false, createdAt: AT, updatedAt: AT,
});
function open(ui: ReactElement, path: string, lentDm?: true) {
  const api = serve({
    'GET /campaigns': () => [suspended],
    'GET /campaigns/1': () => suspended,
    'GET /campaigns/1/invites': () => [invite],
    'GET /campaigns/1/members': () => [seat(1, 'player'), seat(2, 'dm'), seat(3, 'viewer')],
    'GET /campaigns/1/export/preview': () => null,
    'GET /campaigns/1/clone/preview': () => null,
    'GET /campaigns/1/ai-dm': () => refuse(404),
    'GET /campaigns/1/ai-dm/readiness': () => null,
    'GET /campaigns/1/ai-provider': () => null,
  });
  renderAs('dm', (
    <CampaignProvider><CampaignAccessProvider campaignId={1}>
      <Routes><Route path="/c/:campaignId/*" element={ui} /></Routes>
    </CampaignAccessProvider></CampaignProvider>
  ), path, lentDm);
  return api;
}

test.each([[true], [undefined]] as const)('the members page, temporary DM: %s', async (lentDm) => {
  open(<MembersPage />, '/c/1/members', lentDm);
  const card = within(await screen.findByTestId('invite-card'));
  await card.findByRole('button', { name: 'Revoke' });
  for (const name of ['Generate invite link', 'Re-enable invites']) {
    if (lentDm) expect(card.queryByRole('button', { name })).toBeNull();
    else await card.findByRole('button', { name });
  }
  expect(card.queryByText(/You are a temporary DM here\./) !== null).toBe(lentDm === true);

  // A DM's own row still shows the role they have.
  const roles = (select: HTMLElement) => [...(select as HTMLSelectElement).options].map((o) => o.value);
  const row = async (id: number) => within(await screen.findByTestId(`member-row-${id}`)).getAllByRole('combobox')[0];
  const all = ['dm', 'player', 'viewer'];
  const offered = lentDm ? ['player', 'viewer'] : all;
  expect([roles(await row(1)), roles(await row(2)), roles(await row(3))]).toEqual([offered, all, offered]);
  fireEvent.click(screen.getByRole('button', { name: '+ Add member' }));
  expect(roles(within(screen.getByTestId('add-member-dialog')).getByRole('combobox'))).toEqual(offered);

  const lending = within(screen.getByTestId('guest-dm-grants-card'));
  expect(lending.queryByRole('button', { name: 'Grant temporary DM' }) === null).toBe(lentDm === true);
  expect(lending.queryByText(/Only a permanent DM can make someone a DM or lend DM rights\./) !== null).toBe(lentDm === true);
});

test.each([[true], [undefined]] as const)('the campaign settings, temporary DM: %s', async (lentDm) => {
  const api = open(<CampaignSettingsPage />, '/c/1/settings#data', lentDm);
  const invites = within(await screen.findByTestId('public-invites-settings'));
  invites.getByRole('button', { name: 'Revoke all links', hidden: true });
  expect(invites.queryByRole('button', { name: 'Re-enable invites', hidden: true }) === null).toBe(lentDm === true);

  if (lentDm) {
    screen.getByText('You are a temporary DM here. Only a permanent DM can export or copy this campaign.');
    expect(document.getElementById('duplicate')).toBeNull();
    expect(screen.queryByTestId('export-settings')).toBeNull();
    expect([...api.to('GET', '/campaigns/1/export/preview'), ...api.to('GET', '/campaigns/1/clone/preview')]).toEqual([]);
  } else {
    screen.getByTestId('export-settings');
    expect(document.getElementById('duplicate')).not.toBeNull();
  }
});

test('the server backup page does not offer a campaign that is only lent', async () => {
  open(<BackupCard />, '/c/1/x', true);
  await screen.findByRole('option', { name: 'No campaigns available' });
});
