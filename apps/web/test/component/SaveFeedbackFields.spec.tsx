/**
 * A field that was changed says so (#756): in every form with its own Save button, somebody who
 * cannot see the note beside the button hears it at the field. The states themselves are in
 * e2e/tests/save-feedback-state.unit.spec.ts. Replaced a check of the source text (#2327).
 */
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { AiConsoleOverview, AiDmSeat, CampaignSummary } from '@campfire/schema';
import '../../src/i18n';
import { CampaignAccessProvider } from '../../src/app/CampaignAccessContext';
import { CampaignProvider } from '../../src/app/CampaignContext';
import { AiConsoleCard } from '../../src/features/admin/AiConsoleCard';
import { StatusHeader } from '../../src/features/dashboard/StatusHeader';
import AiDmCard from '../../src/features/settings/AiDmCard';
import CampaignSettingsPage from '../../src/features/settings/CampaignSettingsPage';
import { ProviderForm } from '../../src/features/settings/ProviderForm';
import { AT, refuse, renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';
import { campaign } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const overview = AiConsoleOverview.parse({
  killSwitchEnabled: true, serverTokenCap: 100, allowedModels: [], serverProviderConfigured: false, serverProviderType: null,
  serverProviderReady: false, serverCredentialSource: 'none',
  usage: { totalTokensUsed: 0, totalTurns: 0, activeSeatCount: 0, seatCount: 0, serverTokenCap: 100, serverBudgetRemaining: 100, byCampaign: [], byModel: [] },
});
const open = (ui: ReactElement, path?: string) => {
  const api = serve({
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1': () => campaign(),
    'GET /campaigns/1/ai-dm': () => AiDmSeat.parse({ campaignId: 1, createdAt: AT, updatedAt: AT }),
    'PUT /campaigns/1/ai-dm': () => { throw new TypeError('Failed to fetch'); },
    'PUT /campaigns/1/ai-provider': () => refuse(500, 'No room'),
    'PATCH /campaigns/1': () => refuse(500, 'No room'),
    'GET /campaigns/1/ai-dm/readiness': () => null,
    'GET /campaigns/1/ai-provider': () => null,
    'GET /campaigns/1/export/preview': () => null,
    'GET /campaigns/1/clone/preview': () => null,
    'GET /settings/ai': () => overview,
    'GET /settings/ai/pricing': () => null,
    'GET /settings/ai-provider': () => null,
    'POST /settings/ai/kill': () => ({ ...overview, killSwitchEnabled: false }),
  });
  renderAs('dm', <CampaignProvider><CampaignAccessProvider campaignId={1}>{ui}</CampaignAccessProvider></CampaignProvider>, path);
  return api;
};

type Field = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
/** Changes a field, and gives what is read out with it afterwards. */
function change(field: Field): string {
  if (field instanceof HTMLSelectElement) {
    fireEvent.change(field, { target: { value: [...field.options].find((option) => option.value !== field.value)!.value } });
  } else if (field.type === 'checkbox') fireEvent.click(field);
  else fireEvent.change(field, { target: { value: `${field.value}7` } });
  return field.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent).join(' ');
}
const fieldsIn = (el: ParentNode) => [...el.querySelectorAll<Field>('input, select, textarea')];

test('the campaign details on the dashboard', async () => {
  const summary = { campaign: campaign(), currentLocation: null, quests: [], characters: [], sessions: [] } as unknown as CampaignSummary;
  open(<StatusHeader campaignId={1} summary={summary} role="dm" onChange={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: '✎ Edit' }));
  const fields = fieldsIn(screen.getByLabelText('Edit campaign details'));
  expect(fields).toHaveLength(3);
  for (const field of fields) expect(change(field)).toContain('Campaign details has unsaved changes.');
});

test('the campaign details in the settings', async () => {
  open(<Routes><Route path="/c/:campaignId/settings" element={<CampaignSettingsPage />} /></Routes>, '/c/1/settings');
  await screen.findByLabelText('DM controls progression');
  const fields = fieldsIn(document.getElementById('campaign-general')!);
  expect(fields).toHaveLength(5);
  for (const field of fields) expect(change(field)).toContain('Campaign details has unsaved changes.');
});

test('the AI provider', async () => {
  open(<ProviderForm basePath="/campaigns/1/ai-provider" scope="campaign" />);
  await screen.findByLabelText('Provider');
  const fields = fieldsIn(document);
  expect(fields).toHaveLength(4);
  for (const field of fields) expect(change(field)).toMatch(/ has unsaved changes\./);
});

test('the AI settings of a campaign', async () => {
  open(<AiDmCard campaignId={1} campaign={campaign()} onCampaignSaved={() => {}} />);
  await waitFor(() => expect(document.getElementById('ai-dm-comprehension')).not.toBeNull());
  await screen.findByTestId('ai-provider-form-campaign');
  const all = fieldsIn(document.getElementById('ai-dm')!);
  // The choice of who runs the game is saved at once; the provider has its own test above.
  const fields = all.filter((field) => field.type !== 'radio' && !field.id.startsWith('ai-provider-'));
  const subjects = new Set(fields.map((field) => change(field).match(/^(.*) has unsaved changes\./)?.[1]));
  expect(subjects.size).toBe(5);
  expect(subjects).not.toContain(undefined);
});

test('AI instructions that do not reach the server are still there, and the note says so', async () => {
  open(<AiDmCard campaignId={1} campaign={campaign()} onCampaignSaved={() => {}} />);
  const text = await screen.findByLabelText<HTMLTextAreaElement>('Instructions for the AI', { selector: 'textarea' });
  fireEvent.change(text, { target: { value: 'Be terse.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save instructions' }));
  expect(await screen.findByText('Save failed for AI instructions. Your edits are still here; try again.')).toBeTruthy();
  expect(text.value).toBe('Be terse.');
});

test('a failed save opens its fold in the AI settings, and stays on the fold when it is closed again', async () => {
  open(<AiDmCard campaignId={1} campaign={campaign()} onCampaignSaved={() => {}} />);
  await screen.findByTestId('ai-provider-form-campaign');
  for (const [id, save, subject] of [
    ['ai-dm-instructions-input', 'Save instructions', 'AI instructions'],
    ['ai-dm-style', 'Save table style', 'Table style'],
    ['ai-dm-comprehension', 'Save', 'Easy to read'],
    ['ai-dm-narration-language', 'Save language', 'Narration language'],
    ['ai-provider-model-campaign', 'Save provider', 'Campaign AI provider'],
  ]) {
    const place = document.getElementById(id)!;
    const field = fieldsIn(place)[0] ?? place as Field;
    const fold = field.closest('details')!;
    const note = () => fold.querySelector('summary')!.textContent!;
    change(field);
    fold.open = false;
    fireEvent.click(screen.getByRole('button', { name: save, hidden: true }));
    await waitFor(() => expect(fold.open, id).toBe(true));
    fold.open = false;
    expect(note()).toContain(`Save failed for ${subject}`);
    // Changing it again is the next attempt: the note goes, as it does beside the button.
    change(field);
    expect(note()).not.toContain('Save failed');
  }
});

test('the AI console: the limit and the allowed models', async () => {
  open(<AiConsoleCard />);
  expect(change(await screen.findByRole('spinbutton', { name: 'Server token cap' }))).toContain('Server token cap has unsaved changes.');
  expect(change(screen.getByRole('textbox', { name: /allow/i }))).toMatch(/ has unsaved changes\./);
});

test('the main switch of the AI console says whether it is on, and turns the AI off for the server', async () => {
  const api = open(<AiConsoleCard />);
  const control = await screen.findByRole('switch');
  expect(control.getAttribute('aria-checked')).toBe('true');
  await act(async () => fireEvent.click(control));
  expect(api.to('POST', '/settings/ai/kill').map(({ body }) => body)).toEqual([{ enabled: false }]);
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
  expect(screen.getByRole('switch').textContent).toBe('Paused — click to enable');
});
