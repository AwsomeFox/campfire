/**
 * The proposals page, the AI provider form with its privacy notice, and the shared loading and
 * error notes used to stay English in every language (issue #2441).
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AI_EXTERNAL_PROVIDER_PRIVACY, EncounterStatus, LocationStatus, type EncounterWithCombatants } from '@campfire/schema';
import i18n from '../../src/i18n';

const at = '2026-12-01T00:00:00.000Z';
const proposal = (id: number, over: Record<string, unknown>) => ({
  id, campaignId: 7, entityType: 'quest', entityId: null, action: 'create', payload: { title: '11' }, snapshot: null,
  status: 'pending', proposer: '22', proposerUserId: 'u1', note: '', createdAt: at, updatedAt: at, generationProvenance: null, ...over,
});
const pending = [
  proposal(1, {
    proposerUserId: 'ai-dm:7',
    generationProvenance: {
      provider: '33', providerType: null, model: '', endpoint: { scope: '44', baseUrl: null }, promptVersion: '55', promptHash: '6'.repeat(64), sourceHash: null,
      consent: { campaignPolicy: '77', includedInboxCount: 3, excludedInboxByConsent: 4, excludedInboxPrivate: 1 },
      retentionNotice: AI_EXTERNAL_PROVIDER_PRIVACY.retentionNote,
    },
  }),
  proposal(2, { entityType: 'npc', entityId: 9, action: 'update', payload: {}, snapshot: {} }),
  proposal(3, { entityType: 'location', entityId: 8, action: 'delete', payload: {} }),
];
const answers: Record<string, unknown> = {
  'status=pending': pending,
  'status=approved': [proposal(4, { status: 'approved' })],
  'status=rejected': [proposal(5, { status: 'rejected', note: '88' })],
  '/campaigns/7/proposals': [...pending, proposal(6, { status: 'withdrawn' })],
  '/ai-provider': {
    scope: 'server', providerType: 'openai', model: 'm', baseUrl: null, params: {}, configured: true, keyLast4: '4321',
    credentialSource: 'stored', ready: true, allowedModels: [], createdAt: at, updatedAt: at,
  },
};
let isDm = true;

vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  const get = vi.fn(async (url: string) => Object.entries(answers).find(([part]) => url.endsWith(part))?.[1] ?? []);
  return { ...actual, api: { ...actual.api, get } };
});
vi.mock('../../src/app/CampaignAccessContext', () => ({
  useCampaignAccess: () => ({ role: isDm ? 'dm' : 'player', isDm, canDmWrite: isDm }),
}));

vi.mock('../../src/lib/useCampaignEvents', () => ({ useCampaignEvents: () => {} }));

import { AuthContext, type AuthState } from '../../src/app/auth';
import { AiProviderPrivacyNotice } from '../../src/components/AiProviderPrivacyNotice';
import { AudienceField } from '../../src/components/AudienceField';
import { NpcDispositionBadge, QuestStatusBadge } from '../../src/components/EntitySemanticBadges';
import { LocationStatusLabel } from '../../src/components/LocationStatusLabel';
import { PrintControl } from '../../src/components/PrintControl';
import { DmPanel, ErrorNote, Skeleton, SkeletonConditionalRegion, SkeletonRoute } from '../../src/components/ui';
import { CHARACTER_STATUSES, StatusTag } from '../../src/features/characters/status';
import { EncounterStatusTag } from '../../src/features/encounters/EncounterHeaderParts';
import { LifecycleGuidance } from '../../src/features/encounters/EncounterLifecycle';
import { NewCampaignWizard } from '../../src/features/home/NewCampaignWizard';
import ProposalsPage from '../../src/features/proposals/ProposalsPage';
import { ProviderForm } from '../../src/features/settings/ProviderForm';

beforeEach(async () => { isDm = true; await i18n.changeLanguage('ar'); });
afterEach(async () => { cleanup(); await i18n.changeLanguage('en'); });

const show = (page: ReactNode) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={['/c/7/proposals']}><Routes><Route path="/c/:campaignId/proposals" element={page} /></Routes></MemoryRouter>
  </QueryClientProvider>,
);
/** English words a reader would meet: text, hints and names. Product and data words stay as they are. */
const englishWords = (root: HTMLElement) => {
  root.querySelectorAll('time, option, code').forEach((el) => el.remove());
  const named = [...root.querySelectorAll('*')].flatMap((el) => ['aria-label', 'placeholder', 'title'].map((name) => el.getAttribute(name) ?? ''));
  // "5d ago" is the same English on every page; it comes from lib/format.
  return [root.textContent ?? '', ...named].join('\n').replace(/\d+\w ago|Campfire|Claude|OpenAI|Anthropic|Gemini|MCP|API|URL|dmSecret|gpt-4o-mini|title/g, '').match(/[A-Za-z]{2,}/g) ?? [];
};

test('the DM reads the whole proposals page in Arabic', async () => {
  const { container, baseElement } = show(<ProposalsPage />);
  fireEvent.click(await screen.findByLabelText('تحديد الكل (3)'));
  fireEvent.click(screen.getByRole('button', { name: 'موافقة على 3' }));
  expect(screen.getByRole('dialog').textContent).toContain('هل تريد الموافقة على المقترحات المحددة (3)؟');
  expect(screen.getByRole('dialog').textContent).toContain('من بينها مقترح حذف واحد');
  expect(container.textContent).toContain('إنشاء مهمة «11»');
  expect(container.textContent).toContain('تعديل شخصية غير لاعبة رقم 9');
  // The help buttons beside a term belong to the glossary, which has its own texts.
  baseElement.querySelectorAll('[data-term-help], button[aria-label*="mean"]').forEach((el) => el.remove());
  expect(englishWords(baseElement)).toEqual([]);
});

test('a player reads their own proposals in Arabic', async () => {
  isDm = false;
  const { container, baseElement } = show(<ProposalsPage />);
  await screen.findByText('معلّقة');
  expect(container.textContent).toContain('تم سحبه');
  baseElement.querySelectorAll('button[aria-label*="mean"]').forEach((el) => el.remove());
  expect(englishWords(baseElement)).toEqual([]);
});

test('the provider form, its key dialog and the privacy notice are Arabic', async () => {
  const { baseElement } = show(<ProviderForm basePath="/settings/ai-provider" scope="server" />);
  fireEvent.click(await screen.findByRole('button', { name: 'مسح المفتاح المحفوظ' }));
  expect(screen.getByRole('dialog').textContent).toContain('4321');
  expect(screen.getByRole('link', { name: 'إشعار خصوصية الذكاء الاصطناعي' }).getAttribute('href')).toBe('#ai-provider-privacy');
  expect(englishWords(baseElement)).toEqual([]);
});

test('shared loading and error notes follow the language', () => {
  const { baseElement } = render(<>
    <Skeleton /><SkeletonRoute />
    {(['scribe', 'attendance', 'provider-form'] as const).map((preset) => <SkeletonConditionalRegion key={preset} preset={preset} />)}
    <ErrorNote message="…" onRetry={() => {}} onDismiss={() => {}} />
    <ErrorNote message="…" onRetry={() => {}} pending />
  </>);
  expect(screen.getByRole('button', { name: 'إعادة المحاولة' })).toBeTruthy();
  expect(screen.getByText('جارٍ التحميل…')).toBeTruthy();
  expect(englishWords(baseElement)).toEqual([]);
});

test('status words, the print button and the steps of a form are Arabic', async () => {
  const { baseElement } = show(<>
    {['available', 'active', 'completed', 'failed'].map((status) => <QuestStatusBadge key={status} status={status} />)}
    {['friendly', 'neutral', 'hostile', ''].map((disposition) => <NpcDispositionBadge key={disposition} disposition={disposition} />)}
    {LocationStatus.options.map((status) => <LocationStatusLabel key={status} status={status} />)}
    {CHARACTER_STATUSES.map((status) => <StatusTag key={status} status={status} />)}
    {EncounterStatus.options.map((status) => <EncounterStatusTag key={status} status={status} runningHidden={false} canEdit={false} onShowToPlayers={() => {}} />)}
    <PrintControl allowSecrets />
    <DmPanel>…</DmPanel>
  </>);
  expect(screen.getByRole('button', { name: 'طباعة / حفظ PDF' })).toBeTruthy();
  expect(baseElement.textContent).toContain('قيد التحضير');
  expect(englishWords(baseElement).filter((word) => word !== 'PDF')).toEqual([]);
  // The word that a DM typed for an NPC stays as it is.
  show(<NpcDispositionBadge disposition="trusted ally" />);
  expect(screen.getByText('trusted ally')).toBeTruthy();
  for (const step of ['step1', 'step2', 'step3']) expect(i18n.t(`encounters.wizard.${step}`)).toMatch(/^\d\. [^A-Za-z]+$/);
});

test('the stages of a fight and the audience "DM only" are Arabic', () => {
  for (const initiativeRollSupported of [true, false]) {
    for (const status of EncounterStatus.options) {
      show(<LifecycleGuidance
        encounter={{ status, combatants: [], mapAttachmentId: null } as unknown as EncounterWithCombatants}
        isDm canDmWrite characters={[]} campaignHasCompendium currentCombatantName={undefined}
        initiativeRollSupported={initiativeRollSupported}
      />);
      const stages = screen.getByTestId('encounter-lifecycle-checklist');
      expect(stages.textContent).toBe(`1. قيد التحضير2. ${initiativeRollSupported ? 'المبادرة' : 'ترتيب الأدوار'}3. جارية4. منتهية`);
      expect(englishWords(stages.parentElement!.tagName === 'DETAILS' ? stages.parentElement! : stages)).toEqual([]);
      cleanup();
    }
  }
  render(<AudienceField value="dm" onChange={() => {}} entityLabel="NPC" />);
  expect(screen.getByRole('radio', { name: /لسيد اللعبة فقط/ })).toBeTruthy();
});

test('the steps of a new campaign are Arabic', async () => {
  show(<AuthContext.Provider value={{ isAdmin: false, me: null } as unknown as AuthState}><NewCampaignWizard onClose={() => {}} onCreated={() => {}} /></AuthContext.Provider>);
  expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('تفاصيل الحملة');
  expect(document.title).toContain('تفاصيل الحملة');
  fireEvent.change(document.getElementById('cname')!, { target: { value: '11' } });
  fireEvent.click(screen.getByRole('button', { name: /نظام القواعد/ }));
  expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('نظام القواعد');
  fireEvent.click(screen.getByRole('button', { name: /رجوع/ }));
  expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('تفاصيل الحملة');
});

test('the English privacy notice says exactly what the manifest lists', async () => {
  await i18n.changeLanguage('en');
  render(<AiProviderPrivacyNotice />);
  const p = AI_EXTERNAL_PROVIDER_PRIVACY;
  const notice = screen.getByTestId('ai-provider-privacy-notice');
  expect([...notice.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
    ...p.contextCategories.map(({ label, description }) => `${label} — ${description}`),
    ...p.exclusions,
  ]);
  for (const text of [p.noticeTitle, p.localByDefault, p.externalException, p.retentionNote]) expect(notice.textContent).toContain(text);
});
