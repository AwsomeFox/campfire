/** Places, the timeline and the Notification Center, read in Arabic. They used to stay English. */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { Campaign, Location, Notification, TimelineEvent } from '@campfire/schema';
import i18n from '../../src/i18n';
import { localeController } from '../../src/i18n/locale';
import { CampaignAccessProvider } from '../../src/app/CampaignAccessContext';
import { CampaignProvider } from '../../src/app/CampaignContext';
import { RevisionHistoryPanel } from '../../src/components/RevisionHistoryPanel';
import { StaleWriteConflict } from '../../src/components/StaleWriteConflict';
import LocationListPage from '../../src/features/locations/LocationListPage';
import LocationPage from '../../src/features/locations/LocationPage';
import { NotificationsProvider } from '../../src/features/notifications/NotificationsBell';
import NotificationsPage from '../../src/features/notifications/NotificationsPage';
import TimelinePage from '../../src/features/timeline/TimelinePage';
import { AT, refuse, renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

// Parts shared with other pages; they are translated on their own.
vi.mock('../../src/components/NotesRail', () => ({ NotesRail: () => null }));
vi.mock('../../src/components/ImageUpload', () => ({ ImageUpload: () => null }));
vi.mock('../../src/components/AudienceField', () => ({ AudienceField: () => null }));
vi.mock('../../src/components/DetailPageWayfinding', () => ({ DetailPageWayfinding: () => null }));
vi.mock('../../src/components/GetAMapPanel', () => ({ GetAMapPanel: () => null }));
vi.mock('../../src/components/EntitySecrecyControls', () => ({ EntitySecrecyControls: () => null }));
vi.mock('../../src/components/VisibleToPlayersBar', () => ({ VisibleToPlayersBar: () => null }));
vi.mock('../../src/features/ai-portrait/AiPortraitWizard', () => ({ AiPortraitButton: () => null }));
vi.mock('../../src/features/ai-dm/usePageHeaderDraftWithAi', () => ({ usePageHeaderDraftWithAi: () => ({ secondaryAction: null, draftDialog: null }) }));
vi.mock('../../src/features/comments/EntityDiscussion', () => ({ EntityDiscussion: () => null }));

const speak = async (language: 'ar' | 'en') => { localeController.setPreference(language); await i18n.changeLanguage(language); };
beforeAll(installBrowserStubs);
beforeEach(() => speak('ar'));
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await speak('en');
});

/** English words a reader would meet: text, hints and names. */
function englishWords(): string[] {
  const root = document.body.cloneNode(true) as HTMLElement;
  const named = [...root.querySelectorAll('*')].flatMap((el) => ['aria-label', 'placeholder', 'title', 'alt'].map((name) => el.getAttribute(name) ?? ''));
  return [root.textContent ?? '', ...named].join('\n').replace(/Markdown|PDF/g, '').match(/[A-Za-z]{2,}/g) ?? [];
}

const own = { campaignId: 1, createdAt: AT, updatedAt: AT };
const place = (id: number, over: object = {}) => Location.parse({ id, name: String(id), ...own, ...over });
const event = (id: number, over: object = {}) => TimelineEvent.parse({ id, title: String(id), ...own, ...over });

function open(ui: ReactElement, path: string, route: string, routes: Parameters<typeof serve>[0]) {
  const campaign = Campaign.parse({ id: 1, name: '1', status: 'active', createdAt: AT, updatedAt: AT });
  serve({ 'GET /campaigns': () => [campaign], 'GET /campaigns/1': () => campaign, ...routes });
  renderAs('dm', <CampaignProvider><CampaignAccessProvider campaignId={1}><Routes><Route path={route} element={ui} /></Routes></CampaignAccessProvider></CampaignProvider>, path);
}
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));

test('the list of places', async () => {
  open(<LocationListPage />, '/c/1/locations', '/c/:campaignId/locations', { 'GET /campaigns/1/locations': () => [place(1, { status: 'current', dmSecret: '1' }), place(2, { parentId: 1, mapX: 10, mapY: 20 })] });
  await press('+ مكان جديد');
  expect(screen.getByRole('option', { name: 'داخل: 1' })).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('one place: status, pin, editing and deleting', async () => {
  open(<LocationPage />, '/c/1/locations/2', '/c/:campaignId/locations/:locationId', {
    'GET /campaigns/1/locations': () => [place(1), place(2, { parentId: 1 }), place(3, { parentId: 2 })],
    'GET /locations/2': () => place(2, { parentId: 1, status: 'explored', mapX: 10, mapY: 20 }),
  });
  expect(await screen.findByRole('button', { name: 'جعله المكان الحالي' })).toBeTruthy();
  expect(screen.getByText('يحتوي على')).toBeTruthy();
  expect(englishWords()).toEqual([]);
  await press('✎ تعديل');
  expect(screen.getByLabelText(/^المكان الذي يحتويه/)).toBeTruthy();
  await press('حذف المكان');
  expect(await screen.findByRole('dialog', { name: 'هل تريد حذف «2»؟' })).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('two people saved the same place: the way out is in Arabic', async () => {
  open(<LocationPage />, '/c/1/locations/2', '/c/:campaignId/locations/:locationId', {
    'GET /campaigns/1/locations': () => [place(2)],
    'GET /locations/2': () => place(2),
    'PATCH /locations/2': () => refuse(409, 'This was changed by someone else'),
  });
  await press('✎ تعديل');
  await press('حفظ');
  expect(await screen.findByText(/^تغيّر هذا المكان بعد أن فتحته/)).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('the timeline: calendar, a new event and a wrong order', async () => {
  open(<TimelinePage />, '/c/1/timeline', '/c/:campaignId/timeline', {
    'GET /campaigns/1/timeline': () => ({ items: [event(4, { hidden: true, body: '1', dmSecret: '1' })], total: 1, hasMore: false, nextCursor: null }),
    'GET /campaigns/1/timeline/calendar': () => ({ campaignId: 1, currentDate: '', note: '', updatedAt: AT }),
  });
  expect(await screen.findByText('كل الأحداث معروضة، وعددها 1')).toBeTruthy();
  await press('+ حدث جديد');
  fireEvent.change(screen.getByLabelText(/^العنوان/), { target: { value: '1' } });
  fireEvent.change(screen.getByLabelText(/^الترتيب/), { target: { value: '1.5' } });
  await press('إنشاء الحدث');
  expect(screen.getAllByText('يجب أن يكون الترتيب عددًا صحيحًا.').length).toBeGreaterThan(0);
  expect(englishWords()).toEqual([]);
});

test('the Notification Center', async () => {
  open(<NotificationsProvider><NotificationsPage /></NotificationsProvider>, '/notifications', '/notifications', {
    'GET /notifications': () => ({ items: [Notification.parse({ id: 1, userId: 1, campaignId: 1, type: 'recap_posted', title: '1', body: '1', actorName: '2', readAt: null, createdAt: AT })], total: 3, unread: 1, hasMore: true, nextCursor: 'x' }),
    'GET /notifications/unread-count': () => ({ count: 1, unread: 1 }),
  });
  expect(await screen.findByText('الإشعارات المعروضة: 1 من 3')).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('earlier versions, and two people saving at once', async () => {
  serve({ 'GET /revisions/quest/1': () => [] });
  renderAs('dm', <>
    <RevisionHistoryPanel entityType="quest" entityId={1} currentSnapshot={{ body: '1' }} expectedUpdatedAt={AT} onRestored={() => {}} />
    <StaleWriteConflict base={{ body: '1' }} mine={{ body: '2' }} theirs={{ body: '' }} fields={[{ key: 'body', label: '1', merge: true }]} onResolve={() => {}} onReloadAll={() => {}} />
  </>);
  await press(/سجل التعديلات/);
  expect(await screen.findByText(/لا توجد نسخ سابقة بعد|تعذّر تحميل سجل التعديلات/)).toBeTruthy();
  await press('1: الاحتفاظ بمسودتي');
  expect(screen.getByText('ستبقى مسودتك')).toBeTruthy();
  expect(englishWords()).toEqual([]);
});
