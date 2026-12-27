/**
 * A temporary DM may not let people in, make someone a DM, take a copy of the campaign along or choose its AI
 * provider. The pages say so instead of offering buttons and fields that the server refuses.
 */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { AiDmReadiness, AiDmSeat } from '@campfire/schema';
import '../../src/i18n';
import { CampaignAccessProvider } from '../../src/app/CampaignAccessContext';
import { CampaignProvider } from '../../src/app/CampaignContext';
import { BackupCard } from '../../src/features/admin/BackupCard';
import MembersPage from '../../src/features/admin/MembersPage';
import { AiPortraitButton } from '../../src/features/ai-portrait/AiPortraitWizard';
import { AiGateExplainer } from '../../src/features/ai-dm/AiSetupChecklist';
import InboxPage from '../../src/features/notes/InboxPage';
import CampaignSettingsPage from '../../src/features/settings/CampaignSettingsPage';
import { ApiError } from '../../src/lib/api';
import { AT, refuse, renderAs, serve, type Routes as ApiRoutes } from './support/appServer';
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
function open(ui: ReactElement, path: string, lentDm?: true, more: ApiRoutes = {}) {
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
    ...more,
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
  expect(lending.queryByText(/No option lets them .* or choose its AI provider\./) === null).toBe(lentDm === true);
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

test.each([[true], [undefined]] as const)('the AI settings, temporary DM: %s', async (lentDm) => {
  const provider = { providerType: 'openai', model: 'model-a', credentialSource: 'stored', ready: true };
  const api = open(<CampaignSettingsPage />, '/c/1/settings#ai-dm-provider', lentDm, {
    'GET /campaigns/1/ai-dm': () => AiDmSeat.parse({ campaignId: 1, mode: 'co_dm', enabled: true, createdAt: AT, updatedAt: AT }),
    'GET /campaigns/1/ai-dm/readiness': () => AiDmReadiness.parse({
      campaignId: 1, ok: true, driverOk: false, mode: 'co_dm', budgetRemaining: 5, checks: [],
      estimatedCost: { estimatedTotalTokens: 10, note: '' }, provider: { ...provider, configured: true, source: 'campaign' },
    }),
    'GET /campaigns/1/ai-provider': () => ({
      ...provider, scope: 'campaign', campaignId: 1, baseUrl: 'http://ai.test/v1', params: {}, configured: true, keyLast4: '1111',
      allowedModels: [], createdBy: 'user2', createdAt: AT, updatedAt: AT,
    }),
    'POST /campaigns/1/ai-provider/test': () => ({ ok: true, actions: 'ok' }),
  });

  // Everybody who runs the game sees what is set up, and may switch who runs it.
  await screen.findByText("Ready: openai / model-a, this campaign's own.");
  expect(screen.getByRole<HTMLInputElement>('radio', { name: /^Me, without AI/ }).disabled).toBe(false);

  const limit = "You are a temporary DM here. You can use the AI that is set up, but only a permanent DM can choose this campaign's AI provider, model or key, or test the connection.";
  const connection = within(document.getElementById('ai-dm-connection')!);
  if (lentDm) {
    expect(within(document.getElementById('ai-dm-provider')!).getByText(limit)).toBeTruthy();
    expect(screen.queryByTestId('ai-provider-form-campaign')).toBeNull();
    expect(screen.queryByLabelText(/API key/)).toBeNull();
    expect(connection.queryByRole('button')).toBeNull();
    expect(api.to('GET', '/campaigns/1/ai-provider')).toEqual([]);
    return;
  }
  await screen.findByTestId('ai-provider-form-campaign');
  expect(screen.queryByText(limit)).toBeNull();

  // This button tests exactly what is set up.
  fireEvent.click(connection.getByRole('button', { name: 'Test connection' }));
  await connection.findByText('The connection works.');
  expect(api.to('POST', '/campaigns/1/ai-provider/test').map((r) => r.body)).toEqual([
    { providerType: 'openai', model: 'model-a', baseUrl: 'http://ai.test/v1' },
  ]);
});

const askDm = "Only a permanent DM can choose this campaign's AI provider, model or key. Ask one to repair this.";
const askDmOwn = 'Or ask a permanent DM to choose a provider for this campaign.';
test.each([
  ['no provider', 'provider', 'provider.unconfigured', { configured: false }, askDmOwn, 'Or use a provider of your own for this campaign'],
  ["the campaign's provider without a key", 'provider', 'provider.noCredential', { configured: true, source: 'campaign' }, askDm, 'Set up a provider →'],
  ["the campaign's provider without a usable model", 'model', 'model.choose', { configured: true, source: 'campaign', ready: true }, askDm, 'Choose another model →'],
] as const)('the AI connection, %s: a temporary DM is sent to a permanent one', async (_, key, detailKey, provider, words, link) => {
  for (const lentDm of [true, undefined] as const) {
    open(<CampaignSettingsPage />, '/c/1/settings#ai-dm', lentDm, {
      'GET /campaigns/1/ai-dm': () => AiDmSeat.parse({ campaignId: 1, mode: 'co_dm', enabled: true, createdAt: AT, updatedAt: AT }),
      'GET /campaigns/1/ai-dm/readiness': () => AiDmReadiness.parse({
        campaignId: 1, ok: false, driverOk: false, mode: 'co_dm', budgetRemaining: 5, estimatedCost: { estimatedTotalTokens: 10, note: '' },
        provider: { providerType: 'openai', model: 'model-a', source: null, credentialSource: 'none', ready: false, ...provider },
        checks: [{ key, ok: false, status: 'blocked', actor: 'dm', title: '', detail: '', detailKey, fixHref: '/c/1/settings#ai-dm-provider' }],
      }),
    });
    await screen.findByRole('heading', { name: 'Connection' });
    const connection = within(document.getElementById('ai-dm-connection')!);
    if (lentDm) {
      await connection.findByText(words);
      expect(connection.queryAllByRole('link')).toEqual([]);
    } else {
      expect((await connection.findByRole('link', { name: link })).getAttribute('href')).toBe('/c/1/settings#ai-dm-provider');
      expect(connection.queryByText(words)).toBeNull();
    }
    cleanup();
  }
});

test.each([[true], [undefined]] as const)('an AI action refused for its provider, temporary DM: %s', (lentDm) => {
  const refused = new ApiError(400, "Model 'model-b' is not in the server admin's allowlist (model-a).", []);
  open(<AiGateExplainer err={refused} campaignId={1} />, '/c/1/x', lentDm);
  expect(screen.queryByText(askDm) !== null).toBe(lentDm === true);
  const link = screen.queryByRole('link', { name: 'Fix this →' });
  expect(link?.getAttribute('href')).toBe(lentDm ? undefined : '/c/1/settings#ai-dm-provider');
  cleanup();

  // Who runs the game and the budget stay theirs to change.
  open(<AiGateExplainer err={new ApiError(403, 'token budget exhausted', [])} campaignId={1} />, '/c/1/x', lentDm);
  expect(screen.getByRole('link', { name: 'Fix this →' }).getAttribute('href')).toBe('/c/1/settings#ai-dm-budget');
});

test.each([[true], [undefined]] as const)('an inbox sweep without a provider, temporary DM: %s', async (lentDm) => {
  const note = { id: 5, campaignId: 1, kind: 'inbox', body: 'Mirela lied', createdAt: AT, updatedAt: AT };
  open(<InboxPage />, '/c/1/inbox', lentDm, {
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1': () => campaign(),
    'GET /campaigns/1/inbox': () => ({ items: [note], total: 1, limit: 50, offset: 0, hasMore: false }),
    'POST /campaigns/1/inbox/sweep': () => ({
      job: {
        id: 3, campaignId: 1, status: 'disabled', disabledReason: 'no-provider', detail: 'no AI provider configured for this campaign',
        itemsTotal: 1, itemsProposed: 0, itemsSkipped: 0, itemsErrored: 0, createdAt: AT, updatedAt: AT,
      },
      items: [],
    }),
  });
  const sweep = await screen.findByRole<HTMLButtonElement>('button', { name: /sweep/i });
  await waitFor(() => expect(sweep.disabled).toBe(false));
  fireEvent.click(sweep);
  await screen.findByText('no AI provider configured for this campaign');
  expect(screen.queryByText(askDm) !== null).toBe(lentDm === true);
  expect(screen.queryByRole('link', { name: 'Open AI settings' })?.getAttribute('href'))
    .toBe(lentDm ? undefined : '/c/1/settings#ai-dm-provider');
});

test('the server backup page does not offer a campaign that is only lent', async () => {
  open(<BackupCard />, '/c/1/x', true);
  await screen.findByRole('option', { name: 'No campaigns available' });
});

test.each([
  ['dm', undefined, null], ['dm', true, 'anthropic'], ['player', undefined, null],
] as const)('a portrait that the AI could not draw, for a %s, temporary: %s, provider: %s', async (role, lentDm, provider) => {
  serve({
    'POST /campaigns/1/ai-portraits': () => ({
      id: 'j', status: 'succeeded', method: 'external-instructions', provider, prompt: 'A tired ranger', previews: [],
      externalInstructions: ['From the server'],
    }),
  });
  renderAs(role, <AiPortraitButton campaignId={1} target={{ type: 'character', id: 5 }} initialPrompt="A tired ranger" />, '/', lentDm);
  fireEvent.click(screen.getByTestId('ai-portrait-toggle'));
  fireEvent.click(screen.getByRole('button', { name: /^Generate \d/ }));
  const help = within(await screen.findByTestId('ai-portrait-external'));
  help.getByText('A tired ranger');
  help.getByText(provider ? 'The AI provider of this campaign cannot draw pictures.' : /^No AI provider is set up/);
  if (role === 'dm' && !lentDm) {
    expect(help.getByRole('link', { name: /^Choose a provider/ }).getAttribute('href')).toBe('/c/1/settings#ai-dm-provider');
    expect(help.queryByText(/^Ask a permanent DM/)).toBeNull();
  } else {
    help.getByText(/^Ask a permanent DM to choose a provider .* a server admin can also choose one for the whole server\.$/);
    expect(help.queryByRole('link')).toBeNull();
  }
});
