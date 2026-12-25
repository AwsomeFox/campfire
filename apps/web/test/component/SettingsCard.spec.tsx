/** What an administrator reads before switching off sign-in with a password (#447). */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { ServerSettings } from '@campfire/schema';
import i18n from '../../src/i18n';
import { OidcCard } from '../../src/features/admin/OidcCard';
import { SettingsCard } from '../../src/features/admin/SettingsCard';
import { renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const oidc = {
  providerName: 'SSO', issuer: 'https://id.example', clientId: 'campfire', redirectUri: '', adminGroup: '', allowedGroup: '',
  groupsClaim: '', scope: '', clientSecretSet: true, enabled: true, envKeys: [], effectiveRedirectUri: '', configFingerprint: 'a', lastE2eTest: null,
};

test('the switch says who is locked out, and leads to the test that prevents it', async () => {
  serve({ 'GET /settings/oidc': () => oidc });
  renderAs(null, <><SettingsCard settings={ServerSettings.parse({})} onChange={() => {}} /><OidcCard /></>);

  const card = screen.getByRole('heading', { name: 'Server settings' }).parentElement!;
  const row = within(card).getByText('Allow username/password sign-in for non-admin users').parentElement!;
  expect(row.textContent).toContain('non-admins sign in only via OIDC/SSO');
  expect(row.textContent).toContain('server admins can still sign in locally');

  // The text calls the page by the name it has in the menu.
  expect(within(card).getByRole('link', { name: i18n.t('nav.adminAuth') }).getAttribute('href')).toBe('/admin/auth');

  // The link names a button that really is on the page it leads to.
  const link = within(card).getByRole('link', { name: /^Test login/ });
  expect(link.getAttribute('href')).toBe('/admin/auth');
  expect(await screen.findByRole('button', { name: link.textContent!.trim() })).toBeTruthy();
});

test('without a successful test, switching it off warns of the lockout first', async () => {
  const api = serve({ 'GET /settings/oidc': () => oidc });
  renderAs(null, <SettingsCard settings={ServerSettings.parse({ allowLocalLogin: true })} onChange={() => {}} />);
  fireEvent.click(screen.getAllByRole('switch')[0]!);
  const dialog = await screen.findByRole('dialog', { name: 'Disable local sign-in?' });
  expect(dialog.textContent).toContain('lockout risk');
  expect(api.to('PATCH', '/settings')).toHaveLength(0);

  fireEvent.click(within(dialog).getByRole('button', { name: 'Disable local sign-in' }));
  await waitFor(() => expect(api.to('PATCH', '/settings').map((r) => r.body)).toEqual([{ allowLocalLogin: false }]));
});
