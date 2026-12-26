/**
 * The two cards for the AI settings are translated in full (#1579). The app's pseudo language puts
 * an accent on every letter that comes from the catalog, so a plain letter is a word that somebody
 * wrote into the page. That the catalogs hold real Arabic is in
 * e2e/tests/ai-admin-settings-i18n.unit.spec.ts. Replaced checks of the source text (#2327).
 */
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import {
  AiConsoleOverview, AiDmSeat, AiPricingView, AiProviderHealthEntry, AiUsageCampaignRow, Campaign,
} from '@campfire/schema';
import i18n from '../../src/i18n';
import { AiConsoleCard } from '../../src/features/admin/AiConsoleCard';
import AiDmCard from '../../src/features/settings/AiDmCard';
import { AT, renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

beforeAll(installBrowserStubs);
beforeEach(() => i18n.changeLanguage('pseudo'));
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('en');
});

/** Words that are not from the catalog. The provider form and the privacy notice are not translated yet. */
function plainWords(): string[] {
  document.querySelectorAll('[data-testid^="ai-provider-form-"], [data-testid="ai-provider-privacy-notice"]').forEach((part) => { part.innerHTML = ''; part.removeAttribute('aria-label'); });
  const texts = [...document.body.querySelectorAll('*')].flatMap((el) => [
    ...[...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE && el.tagName !== 'TEXTAREA').map((node) => node.textContent),
    el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('alt'),
  ]);
  return texts.flatMap((text) => (/[A-Za-z]{2,}/.test(text ?? '') ? [text!.trim()] : []));
}
const pseudo = (key: string) => i18n.t(key);

async function openCampaignCard() {
  serve({
    'GET /campaigns/1/ai-dm': () => AiDmSeat.parse({
      campaignId: 1, enabled: true, mode: 'co_dm', tokenBudget: 1000, tokensUsed: 5, tokensReserved: 2, tokensUnknown: 1,
      inheritedFields: ['instructions', 'tokenBudget'], createdAt: AT, updatedAt: AT,
    }),
    'GET /campaigns/1/ai-dm/readiness': () => null,
    'PUT /campaigns/1/ai-dm': () => { throw new TypeError('offline'); },
  });
  renderAs('dm', <AiDmCard campaignId={1} campaign={Campaign.parse({ id: 1, name: '1', createdAt: AT, updatedAt: AT })} onCampaignSaved={() => {}} />);
  await screen.findByText(pseudo('settings.aiDm.title'));
  await screen.findByTestId('ai-provider-form-campaign');
}

test('the AI settings of a campaign', async () => {
  await openCampaignCard();
  expect(plainWords()).toEqual([]);
});

test('the AI settings when a save fails, or the token limit is not a number that counts', async () => {
  await openCampaignCard();
  fireEvent.click(screen.getAllByRole('radio')[1]!);
  await screen.findByText(pseudo('settings.aiDm.errors.saveMode'));
  const save = (section: string) => fireEvent.click(screen.getByText(pseudo(`settings.aiDm.${section}.save`)));
  const sections = ['budget', 'instructions', 'tableStyle', 'comprehension'];
  sections.forEach(save);
  for (const section of sections) {
    // Beside the button; the fold around it says it a second time, for when it is closed.
    await screen.findByText(i18n.t('common.saveFeedback.failure', { subject: pseudo(`settings.aiDm.${section}.feedbackSubject`) }), { selector: '[role="alert"]' });
  }
  fireEvent.change(screen.getByLabelText(pseudo('settings.aiDm.budget.label')), { target: { value: '-5' } });
  save('budget');
  await waitFor(() => expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toContain(
    i18n.t('common.saveFeedback.failureWithDetail', {
      subject: pseudo('settings.aiDm.budget.feedbackSubject'), error: pseudo('settings.aiDm.errors.invalidBudget').replace(/[.]$/, ''),
    }),
  ));
  expect(plainWords()).toEqual([]);
});

test('an AI card that could not be loaded', async () => {
  vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
  renderAs('dm', <AiDmCard campaignId={1} campaign={Campaign.parse({ id: 1, name: '1', createdAt: AT, updatedAt: AT })} onCampaignSaved={() => {}} />);
  await screen.findByRole('button', { name: pseudo('common.retry') });
  expect(plainWords()).toEqual([]);
});

const usage = { totalTokensUsed: 5, totalTurns: 1, activeSeatCount: 1, seatCount: 1, serverTokenCap: 100, serverBudgetRemaining: 95 };
const seat = AiUsageCampaignRow.parse({
  campaignId: 1, campaignName: '1', enabled: true, model: '', tokenBudget: 10, tokensUsed: 5, tokensReserved: 1, tokensUnknown: 1, tokensOverage: 1, turnCount: 1, lastTurnAt: AT,
});

test.each([
  ['switched on and in use', { killSwitchEnabled: true, usage: { ...usage, byCampaign: [seat], byModel: [{ model: '', tokensUsed: 5, turnCount: 1, seats: 1 }] } }],
  ['switched off and new', { killSwitchEnabled: false, usage: { ...usage, serverTokenCap: 0, byCampaign: [], byModel: [] } }],
])('the AI console, %s', async (_state, extra) => {
  const overview = AiConsoleOverview.parse({
    serverTokenCap: 100, allowedModels: [], serverProviderConfigured: false, serverProviderType: null,
    serverProviderReady: false, serverCredentialSource: 'none', ...extra,
  });
  serve({
    'GET /settings/ai': () => overview,
    'GET /settings/ai/pricing': () => AiPricingView.parse({ entries: [], reference: [], referenceAsOf: '2026-01-01', updatedAt: null, updatedBy: '' }),
    'GET /settings/ai-provider': () => null,
    'PUT /settings/ai/caps': () => overview,
    'POST /settings/ai/health': () => [AiProviderHealthEntry.parse({
      scope: 'server', campaignId: null, campaignName: null, ok: true, providerType: '-', model: '', actions: 'failed', error: null,
    })],
  });
  renderAs('dm', <AiConsoleCard />);
  await screen.findByText(pseudo('admin.aiConsole.title'));
  await screen.findByText(pseudo('admin.pricing.heading'));
  // Each of these brings more words: findings, a result, and a saved change.
  fireEvent.change(await screen.findByRole('textbox', { name: pseudo('admin.aiConsole.allowlist.inputLabel') }), { target: { value: '1 1\n2\n2' } });
  fireEvent.click(screen.getByRole('button', { name: pseudo('admin.aiConsole.health.testAll') }));
  await screen.findByText(pseudo('admin.aiConsole.health.serverDefault'));
  fireEvent.click(screen.getByRole('button', { name: pseudo('admin.aiConsole.caps.save') }));
  await waitFor(() => expect(plainWords()).toEqual([]));
});

test('the AI console when it cannot be loaded, and when a change to it fails', async () => {
  let reachable = false;
  const offline = () => { throw new TypeError('offline'); };
  const overview = AiConsoleOverview.parse({
    serverTokenCap: 100, allowedModels: [], serverProviderConfigured: false, serverProviderType: null, serverProviderReady: false,
    serverCredentialSource: 'none', killSwitchEnabled: true, usage: { ...usage, byCampaign: [], byModel: [] },
  });
  serve({
    'GET /settings/ai': () => (reachable ? overview : offline()),
    'GET /settings/ai/pricing': () => AiPricingView.parse({ entries: [], reference: [], referenceAsOf: '2026-01-01', updatedAt: null, updatedBy: '' }),
    'GET /settings/ai-provider': () => null,
    'POST /settings/ai/kill': offline,
    'POST /settings/ai/health': offline,
    'PUT /settings/ai/caps': offline,
  });
  renderAs('dm', <AiConsoleCard />);
  await screen.findByText(pseudo('admin.errors.loadAiConsole'));

  reachable = true;
  fireEvent.click(screen.getByRole('button', { name: pseudo('common.retry') }));
  await screen.findByText(pseudo('admin.pricing.heading'));
  fireEvent.click(screen.getByRole('button', { name: pseudo('admin.aiConsole.caps.save') }));
  await screen.findByText(i18n.t('common.saveFeedback.failure', { subject: pseudo('admin.aiConsole.caps.feedbackSubject') }));
  fireEvent.click(screen.getByRole('switch', { name: pseudo('admin.aiConsole.killSwitch.onButton') }));
  await screen.findByText(pseudo('admin.errors.toggleKillSwitch'));
  await waitFor(() => expect(plainWords()).toEqual([]));
  fireEvent.click(screen.getByRole('button', { name: pseudo('admin.aiConsole.health.testAll') }));
  await screen.findByText(pseudo('admin.errors.runHealthCheck'));
  await waitFor(() => expect(plainWords()).toEqual([]));
});
