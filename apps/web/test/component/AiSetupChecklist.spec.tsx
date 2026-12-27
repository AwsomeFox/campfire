/**
 * The steps to set up the AI (#519): the count of the finished steps and "ready" never disagree,
 * and every step is in the reader's language, also one that only a newer server knows. The rules
 * themselves are in apps/server/test/unit/ai-dm-readiness-rules.spec.ts. Replaced checks of the
 * source text (#2327).
 */
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { AiDmReadiness, type AiDmReadinessCheck } from '@campfire/schema';
import i18n from '../../src/i18n';
import { AiSetupChecklist } from '../../src/features/ai-dm/AiSetupChecklist';
import { renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

beforeAll(installBrowserStubs);
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('en');
});

const check = (key: AiDmReadinessCheck['key'], detailKey: string, extra: Partial<AiDmReadinessCheck> = {}) => ({
  key, ok: true, status: 'ok', actor: 'dm', title: `title of ${key}`, detail: `detail of ${key}`, detailKey, ...extra,
});
const off = check('mode', 'mode.off', { ok: false, status: 'blocked', fixHref: '/c/1/settings#ai-dm-mode' });
const noRules = check('rulesContent', 'rulesContent.missing', { ok: false, status: 'warning' });

async function open(readiness: object) {
  serve({
    'GET /campaigns/1/ai-dm/readiness': () => AiDmReadiness.parse({
      campaignId: 1, ok: true, driverOk: false, mode: 'co_dm', budgetRemaining: 5, estimatedCost: { estimatedTotalTokens: 10, note: '' },
      provider: { configured: true, providerType: 'openai', model: 'm', source: 'campaign', credentialSource: 'stored', ready: true },
      ...readiness,
    }),
  });
  renderAs('dm', <AiSetupChecklist campaignId={1} isAdmin={false} />);
  await screen.findByRole('list');
}
const step = (title: string) => within(screen.getByText(title).closest('li')!);

test('with the AI switched off it is not ready, whatever else is done, and the step leads to the choice', async () => {
  await open({ mode: 'off', ok: false, checks: [check('serverFlag', 'serverFlag.on'), off] });
  expect(screen.queryByText('The AI DM is ready')).toBeNull();
  expect(screen.getByText('1 of 2 steps done')).toBeTruthy();
  const mode = step('Who runs the game');
  expect(mode.getByText(/^No AI takes part in this campaign\./)).toBeTruthy();
  expect(mode.getByRole('link', { name: /^Choose who runs the game/ }).getAttribute('href')).toBe('/c/1/settings#ai-dm-mode');
});

test.each([
  ['co_dm', { ok: true, driverOk: false }, 'mode.coDm', /^You run the game, with AI help/],
  ['driver', { ok: true, driverOk: true }, 'mode.driver', /^The AI runs the game as the DM, and you approve every change/],
  ['driver', { ok: true, driverOk: true }, 'mode.alone', /^The AI runs the game alone/],
])('in %s mode it is ready when all steps that count are done; advice does not count', async (mode, state, detailKey, words) => {
  await open({ mode, ...state, checks: [check('mode', detailKey), noRules] });
  expect(screen.getByText('The AI DM is ready')).toBeTruthy();
  expect(screen.getByText('1 of 1 steps done')).toBeTruthy();
  expect(step('Who runs the game').getByText(words)).toBeTruthy();
});

test('an AI that cannot run the game yet is not ready', async () => {
  await open({ mode: 'driver', ok: true, driverOk: false, checks: [check('mode', 'mode.driver')] });
  expect(screen.queryByText('The AI DM is ready')).toBeNull();
});

test('the steps are in Arabic, with the numbers in them; one that this app does not know stays as the server wrote it', async () => {
  await i18n.changeLanguage('ar');
  await open({ checks: [
    check('serverCap', 'serverCap.reached', { ok: false, status: 'blocked', detailParams: { total: 1234, cap: 5000 } }),
    check('writeMode', 'writeMode.brandNew'),
  ] });
  const [cap, unknown] = screen.getAllByRole('listitem').map((item) => item.textContent!);
  expect(cap).toContain('استُهلك حد الذكاء الاصطناعي للخادم كله (الرموز: 1,234 من 5,000)');
  expect(cap).not.toContain('detail of serverCap');
  expect(unknown).toContain('detail of writeMode');
});
