/**
 * The pages a person meets first: signing in, joining, the campaign list, a new campaign and the
 * campaign's home page. They used to stay English in Arabic.
 */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { Attachment, Campaign, CampaignSummary, Character, InvitePreview, Location, Npc, PartyCharacter, Quest, ScheduledSessionWithRsvps, effectivePermissionsFor } from '@campfire/schema';
import i18n from '../../src/i18n';
import { localeController } from '../../src/i18n/locale';
import { CampaignProvider } from '../../src/app/CampaignContext';
import { AuthStatusProvider } from '../../src/app/AuthStatusGate';
import { AuthContext, type AuthState } from '../../src/app/auth';
import { RouteErrorBoundary } from '../../src/app/RouteErrorBoundary';
import { ConfirmDialog } from '../../src/components/ConfirmDialog';
import { PasswordInput } from '../../src/components/PasswordInput';
import { JoinPage } from '../../src/features/auth/JoinPage';
import { LoginPage } from '../../src/features/auth/LoginPage';
import { OidcRecoveryPage } from '../../src/features/auth/OidcRecoveryPage';
import { ResetPasswordPage } from '../../src/features/auth/ResetPasswordPage';
import { SetupPage } from '../../src/features/auth/SetupPage';
import { SignupPage } from '../../src/features/auth/SignupPage';
import { HomePage } from '../../src/features/home/HomePage';
import DashboardPage from '../../src/features/dashboard/DashboardPage';
import { HandoutsCard } from '../../src/features/dashboard/HandoutsCard';
import { NotificationsBell, NotificationsPanel, NotificationsProvider } from '../../src/features/notifications/NotificationsBell';
import { AT, refuse, renderAs, serve, type Routes as Answers } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';
import { AsMember } from './support/fight';

beforeAll(installBrowserStubs);
const speak = async (language: 'ar' | 'en') => { localeController.setPreference(language); await i18n.changeLanguage(language); };
beforeEach(() => speak('ar'));
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await speak('en');
});

/** English words a reader would meet: text, hints and names. Names of products, games and time zones stay. */
function englishWords(): string[] {
  const root = document.body.cloneNode(true) as HTMLElement;
  // Still English, with texts of their own: the help beside a term, asking for a check, the discussion.
  root.querySelectorAll('[data-term-help], button[aria-label*="mean"], style, #dashboard-rail-panel-checks, #dashboard-rail-panel-talk').forEach((el) => el.remove());
  const named = [...root.querySelectorAll('*')].flatMap((el) => ['aria-label', 'placeholder', 'title', 'alt'].map((name) => el.getAttribute(name) ?? ''));
  return [root.textContent ?? '', ...named].join('\n')
    .replace(/Campfire|campfire v[\w.+-]*|D&D 5e|Pathfinder 2e|Open Legend|MCP|JSON|Markdown|PDF|SSO|\.zip|\.json|cf_reset_|Escape|Ctrl|Shift|\bUTC\b|\bDC\b|\bDEX\b|\d(?:kh|dl)\d/g, '')
    .match(/[A-Za-z]{2,}/g) ?? [];
}

/** Mounts a page for somebody who is not signed in. */
function renderSignedOut(ui: ReactElement, path: string) {
  const auth: AuthState = {
    me: null, ready: true, connectionError: false, staleIdentity: false, lastSyncedAt: null, sessionExpired: false,
    isAdmin: false, roleIn: () => null, refresh: async () => {}, logout: async () => {},
  };
  return render(<MemoryRouter initialEntries={[path]}><AuthContext.Provider value={auth}><AuthStatusProvider>{ui}</AuthStatusProvider></AuthContext.Provider></MemoryRouter>);
}

const status = (over: object) => () => ({
  setupRequired: false, localLoginEnabled: true, signupEnabled: true, oidcEnabled: false, oidcProviderName: null, version: '1', ...over,
});

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label, { selector: 'input' }), { target: { value } });

test('signing in, and what is said when it fails', async () => {
  serve({
    'GET /auth/status': status({ oidcEnabled: true, oidcProviderName: '1' }),
    'POST /auth/login': () => refuse(401, 'Invalid credentials'),
  });
  renderSignedOut(<LoginPage />, '/login');
  fireEvent.click(await screen.findByRole('button', { name: 'تسجيل الدخول باسم المستخدم وكلمة المرور بدلًا من ذلك' }));
  type('اسم المستخدم', '1');
  type('كلمة المرور', '2');
  fireEvent.click(screen.getByRole('button', { name: 'تسجيل الدخول' }));
  expect((await screen.findByRole('alert')).textContent).toBe('اسم المستخدم أو كلمة المرور غير صحيحة.');
  expect(englishWords()).toEqual([]);
});

test('making an account, and the first account of a server', async () => {
  serve({ 'GET /auth/status': status({}) });
  const signup = renderSignedOut(<SignupPage />, '/signup');
  await screen.findByRole('button', { name: 'إنشاء حساب' });
  type('كلمة المرور', '12345678');
  type('تأكيد كلمة المرور', '1');
  type('اسم المستخدم', 'a b');
  fireEvent.click(screen.getByRole('button', { name: 'إنشاء حساب' }));
  expect(await screen.findByText(/يمكن أن يحتوي اسم المستخدم/)).toBeTruthy();
  expect(englishWords()).toEqual([]);
  signup.unmount();

  serve({ 'GET /auth/status': status({ setupRequired: true }) });
  renderSignedOut(<SetupPage />, '/setup');
  await screen.findByRole('button', { name: 'أشعل النار' });
  expect(englishWords()).toEqual([]);
});

test.each(['player', 'viewer'] as const)('joining as a %s with an invite', async (role) => {
  serve({
    'GET /auth/status': status({}),
    'GET /invites/abc': () => InvitePreview.parse({
      campaignId: 1, campaignName: '11', role, expiresAt: AT,
      permissions: effectivePermissionsFor(role, false),
    }),
  });
  renderSignedOut(<Routes><Route path="/join/:code" element={<JoinPage />} /></Routes>, '/join/abc');
  expect(await screen.findByText('أنت مدعو إلى 11')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'سجّل الدخول' }).getAttribute('href')).toContain('/login');
  expect(englishWords()).toEqual([]);
});

test('an invite that no longer works', async () => {
  serve({ 'GET /auth/status': status({}), 'GET /invites/abc': () => refuse(404, 'Invite not found') });
  renderSignedOut(<Routes><Route path="/join/:code" element={<JoinPage />} /></Routes>, '/join/abc');
  expect(await screen.findByText(/رابط الدعوة هذا غير صالح/)).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('a forgotten password and a failed single sign-on', async () => {
  serve({ 'GET /auth/status': status({}) });
  const reset = renderSignedOut(<ResetPasswordPage />, '/reset-password?code=1');
  fireEvent.click(screen.getByRole('button', { name: 'تعيين كلمة المرور الجديدة' }));
  expect(await screen.findByText(/8 أحرف على الأقل/, { selector: '[role=alert], [role=alert] *' })).toBeTruthy();
  expect(englishWords()).toEqual([]);
  reset.unmount();

  renderSignedOut(<OidcRecoveryPage />, '/auth/recovery?category=group_denied');
  expect(screen.getByRole('heading').textContent).toMatch(/[ء-ي]/);
  expect(englishWords()).toEqual([]);
});

test('the show and hide button of a password is named after its field', async () => {
  const names = () => screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'));
  const fields = () => <><PasswordInput id="a" /><PasswordInput id="b" revealNoun={i18n.t('auth.revealNoun.confirm')} /></>;
  const arabic = renderAs(null, fields());
  expect(names()).toEqual(['إظهار كلمة المرور', 'إظهار تأكيد كلمة المرور']);
  arabic.unmount();
  await speak('en');
  renderAs(null, fields());
  expect(names()).toEqual(['Show password', 'Show confirm password']);
  screen.getAllByRole('button').forEach((button) => fireEvent.click(button));
  expect(names()).toEqual(['Hide password', 'Hide confirm password']);
});

const campaign = (id: number, over: object = {}) => Campaign.parse({ id, name: String(id), createdAt: AT, updatedAt: AT, ...over });

test('the campaign list with its filters, archive and trash', async () => {
  serve({
    'GET /campaigns': () => [campaign(1, { sessionCount: 3, latestSessionNumber: 12 }), campaign(2, { status: 'paused' })],
    'GET /campaigns/allowance': () => ({
      canCreate: true, reason: 'ok', activePerUser: { used: 1, max: 5 }, hasPendingRequest: false,
    }),
    'GET /campaigns/trash': () => [campaign(3, { deletedAt: new Date().toISOString() })],
  });
  renderAs('dm', <CampaignProvider><HomePage /></CampaignProvider>);
  expect(await screen.findByText('الجلسة 12 · الملخصات: 3')).toBeTruthy();
  expect(screen.getByText('متوقفة مؤقتًا', { selector: '.cf-chip' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'حذف نهائي' }));
  expect(screen.getByRole('dialog').textContent).toContain('هل تريد حذف «3» نهائيًا؟');
  expect(englishWords()).toEqual([]);
});

test('an empty list, and a server where not everybody may make a campaign', async () => {
  serve({
    'GET /campaigns/allowance': () => ({
      canCreate: false, reason: 'policy_requires_approval', activePerUser: { used: 0, max: null }, hasPendingRequest: false,
    }),
  });
  renderAs(null, <CampaignProvider><HomePage /></CampaignProvider>);
  expect(await screen.findByRole('button', { name: 'طلب الإذن بإنشاء الحملات' })).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('the first step of a new campaign', async () => {
  serve({});
  renderAs(null, <CampaignProvider><HomePage /></CampaignProvider>, '/?newCampaign=1');
  fireEvent.submit((await screen.findByRole('button', { name: /التالي/ })).closest('form')!);
  expect(await screen.findByText('أدخل اسمًا لحملتك.')).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

function homePage(): Answers {
  const soon = new Date(Date.now() + 86_400_000).toISOString();
  const own = { campaignId: 1, createdAt: AT, updatedAt: AT };
  return {
    'GET /campaigns': () => [campaign(1)],
    'GET /campaigns/1/summary': () => CampaignSummary.parse({
      campaign: campaign(1), currentLocation: null,
      quests: [{ ...Quest.parse({ id: 1, title: '1', ...own }), objectives: [{ id: 1, questId: 1, text: '2', done: false, sortOrder: 0 }] }],
      npcs: [Npc.parse({ id: 1, name: '3', ...own })],
      locations: [Location.parse({ id: 1, name: '4', ...own })],
      characters: [Character.parse({ id: 1, name: '5', ...own })],
      party: [PartyCharacter.parse({ ...Character.parse({ id: 1, name: '5', ...own }), conditions: ['Poisoned'] })], sessions: [{ id: 1, number: 3, title: '', recapExcerpt: '', ...own }], encounters: [], timeline: [],
      treasury: { cp: 0, sp: 0, ep: 0, gp: 0, pp: 0 }, inventoryCount: 0, commentCount: 0, inProgressSession: null,
      nextSession: ScheduledSessionWithRsvps.parse({ id: 1, scheduledAt: soon, durationMinutes: 210, rsvps: [], ...own }),
      openInboxCount: 0,
    }),
    'GET /campaigns/1/catch-up': () => ({ since: null, lastCaughtUpAt: null, totalCount: 0, truncated: false, quests: [], sessions: [], timeline: [], schedules: [] }),
    'GET /campaigns/1/attachments': () => [
      Attachment.parse({ id: 1, campaignId: 1, uploaderUserId: '1', filename: '6', mime: 'image/png', size: 1, kind: 'image', hidden: true, createdAt: AT, updatedAt: AT }),
    ],
    'GET /campaigns/1/notes': () => ({ items: [{ id: 1, campaignId: 1, body: '7', visibility: 'private', createdAt: AT, updatedAt: new Date().toISOString() }], nextCursor: null }),
  };
}

test.each(['dm', 'player'] as const)('the home page of a campaign for a %s', async (role) => {
  serve(homePage());
  renderAs(role, <CampaignProvider><Routes><Route path="/c/:campaignId" element={<AsMember role={role}><DashboardPage /></AsMember>} /></Routes></CampaignProvider>, '/c/1');
  await screen.findByText('سجل الجلسات');
  if (role === 'dm') await screen.findByText('إضافة نشرة');
  await waitFor(() => expect(screen.getByText('ملاحظاتي', { selector: '.card-kicker' })).toBeTruthy());
  expect(screen.getByText(/3 س 30 د/)).toBeTruthy();
  expect(screen.getByText('مسموم')).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('adding a handout, and the warning before it is shown to the players', async () => {
  serve(homePage());
  renderAs('dm', <AsMember role="dm"><HandoutsCard campaignId={1} /></AsMember>, '/c/1');
  expect(await screen.findByText('إضافة نشرة')).toBeTruthy();
  expect(screen.getByTestId('map-purpose-preview-handout').textContent).toContain('تبقى الملفات المخفية لسيد اللعبة فقط');
  fireEvent.click(screen.getByRole('button', { name: 'كشف' }));
  expect(within(screen.getByRole('dialog')).getByTestId('map-purpose-preview-handout')).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('the bell in the menu bar and what it opens', async () => {
  const note = (id: number) => ({ id, userId: 1, campaignId: 1, type: 'quest_updated', title: String(id), body: '', readAt: null, createdAt: new Date().toISOString(), data: null });
  const notes = Array.from({ length: 30 }, (_, i) => note(i + 1));
  let answer = notes;
  serve({
    'GET /notifications/unread-count': () => ({ count: 35, membershipChanged: false }),
    'GET /notifications': () => ({ items: answer }),
    'POST /notifications/mark-read': () => refuse(500),
  });
  renderAs('dm', <CampaignProvider><NotificationsProvider><NotificationsBell /><NotificationsPanel /></NotificationsProvider></CampaignProvider>, '/c/1');
  const bell = await screen.findByRole('button', { name: 'الإشعارات (غير المقروءة: 35)' });
  fireEvent.click(bell);
  fireEvent.click(await screen.findByRole('button', { name: 'تعليم المعروضة كمقروءة (30)' }));
  expect(await screen.findByText('تعذّر تعليم الإشعارات المعروضة كمقروءة.')).toBeTruthy();
  for (const [button, question] of [
    ['تعليم إشعارات الحملة كمقروءة', 'هل تريد تعليم كل إشعارات هذه الحملة كمقروءة؟'],
    ['تعليم الكل كمقروء (35)', 'هل تريد تعليم كل الإشعارات كمقروءة (35)؟'],
  ] as const) {
    fireEvent.click(screen.getByRole('button', { name: button }));
    expect(screen.getByText(question)).toBeTruthy();
    expect(englishWords()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'إلغاء' }));
  }
  fireEvent.click(screen.getByRole('button', { name: 'إغلاق الإشعارات' }));
  answer = [];
  fireEvent.click(bell);
  expect(await screen.findByText('لا شيء بعد')).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('a page that breaks, and a dialog that is at work', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const Broken = () => { throw new Error('x'); };
  renderAs(null, <><RouteErrorBoundary><Broken /></RouteErrorBoundary>
    <ConfirmDialog title="1" busy onConfirm={() => {}} onCancel={() => {}} /></>);
  expect(screen.getByRole('button', { name: 'إعادة التحميل' })).toBeTruthy();
  expect(englishWords()).toEqual([]);
});
