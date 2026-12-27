/** The inventory, notes, the discussion and picture uploads, read in Arabic. They used to stay English. */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { Campaign, CampaignMember, Character, Comment, InventoryItem, Note, Treasury } from '@campfire/schema';
import i18n from '../../src/i18n';
import { localeController } from '../../src/i18n/locale';
import { CampaignAccessProvider } from '../../src/app/CampaignAccessContext';
import { CampaignProvider } from '../../src/app/CampaignContext';
import { ImageUpload, MapUploadButton } from '../../src/components/ImageUpload';
import { NotesRail } from '../../src/components/NotesRail';
import { CommentsThread } from '../../src/features/comments/CommentsThread';
import InventoryPage from '../../src/features/inventory/InventoryPage';
import { AT, renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

// Shared with other pages; translated on its own.
vi.mock('../../src/components/RevisionHistoryPanel', () => ({ RevisionHistoryPanel: () => null }));

const speak = async (language: 'ar' | 'en') => { localeController.setPreference(language); await i18n.changeLanguage(language); };
beforeAll(installBrowserStubs);
beforeEach(() => speak('ar'));
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await speak('en');
});

/** English words a reader would meet: text, hints and names. The marks "required" and "optional" of every form come with the pages of places; the icon library names its icons in English. */
function englishWords(): string[] {
  const root = document.body.cloneNode(true) as HTMLElement;
  const named = [...root.querySelectorAll('*')].flatMap((el) => ['aria-label', 'placeholder', 'title', 'alt'].map((name) => el.getAttribute(name) ?? ''));
  return [root.textContent ?? '', ...named].join('\n').replace(/Markdown|Backpack|required|optional|\((pp|gp|ep|sp|cp)\)/g, '').match(/[A-Za-z]{2,}/g) ?? [];
}

const own = { campaignId: 1, createdAt: AT, updatedAt: AT };
const item = (id: number, over: object = {}) => InventoryItem.parse({ id, name: String(id), ownerType: 'party', ...own, ...over });

function open(ui: ReactElement, routes: Parameters<typeof serve>[0]) {
  const campaign = Campaign.parse({ id: 1, name: '1', status: 'active', createdAt: AT, updatedAt: AT });
  const api = serve({ 'GET /campaigns': () => [campaign], 'GET /campaigns/1': () => campaign, ...routes });
  renderAs('dm', <CampaignProvider><CampaignAccessProvider campaignId={1}><Routes><Route path="/c/:campaignId/inventory" element={ui} /></Routes></CampaignAccessProvider></CampaignProvider>, '/c/1/inventory');
  return api;
}
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));

test('the inventory: money, an item from the compendium, deleting and adding', async () => {
  open(<InventoryPage />, {
    'GET /campaigns/1/inventory': () => [
      item(1, { qty: 2, weight: 1.5 }),
      item(2, { ruleEntryId: 3, compendiumState: 'linked_updated', compendiumSnapshot: { slug: '1', name: '1', type: 'item', sourceUrl: 'https://campfire.test', body: '1' } }),
    ],
    'GET /campaigns/1/treasury': () => Treasury.parse({ campaignId: 1, gp: 5, updatedAt: AT, createdAt: AT }),
  });
  expect(await screen.findByText('تغيّر في الموسوعة')).toBeTruthy();
  expect(englishWords()).toEqual([]);
  await press('حذف 1');
  expect(await screen.findByText('سيُنقل 1 (×2) إلى المحذوفات. يمكن استعادته منها إلى أن يُحذف نهائيًا.')).toBeTruthy();
  await press('إلغاء');
  await press('+ إضافة عنصر');
  expect(englishWords()).toEqual([]);
});

test('the inventory: a filter that leaves nothing', async () => {
  open(<InventoryPage />, { 'GET /campaigns/1/inventory': () => [item(1)] });
  await press('مُجهَّز');
  expect(screen.getByText('لا توجد عناصر مطابقة لهذه التصفية.')).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('every kind of link to the compendium has an Arabic name', () => {
  for (const state of InventoryItem.shape.compendiumState.removeDefault().unwrap().options) {
    expect(i18n.t(`inventory.compendium.state.${state}`)).toMatch(/^[^A-Za-z]+$/);
  }
});

test('notes beside a page: who may read them, and a whisper', async () => {
  open(<NotesRail campaignId={1} entityType="quest" entityId={5} />, {
    'GET /campaigns/1/notes': () => ({ items: [Note.parse({ id: 1, body: '1', visibility: 'whisper', recipientUserId: '2', recipientName: '2', authorUserId: '1', authorName: '1', ...own })], total: 2, hasMore: true, nextCursor: 'x' }),
    'GET /campaigns/1/members': () => [CampaignMember.parse({ id: 1, userId: 2, username: '2', displayName: '', role: 'dm', disabled: false, characterId: null, ...own })],
  });
  expect(await screen.findByText('همسة إلى 2')).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: /^همسة/ }));
  expect(await screen.findByRole('option', { name: '2 (سيد اللعبة)' })).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('the discussion: a comment, a reply and the speaking character', async () => {
  const comment = (id: number, over: object = {}) => Comment.parse({ id, entityType: 'quest', entityId: 5, parentId: null, body: '1', authorUserId: '1', authorName: '1', ...own, ...over });
  open(<CommentsThread campaignId={1} entityType="quest" entityId={5} />, {
    'GET /campaigns/1/comments': () => ({
      items: [{ root: comment(1, { inCharacter: true, characterId: 4, characterName: '4', updatedAt: '2026-01-02T00:00:00.000Z', editedBy: '2', editedByName: '5' }), replies: [comment(2, { parentId: 1, updatedAt: '2026-01-02T00:00:00.000Z', editedBy: '2' })], replyCount: 3, replyHasMore: true, replyNextCursor: 'x' }],
      totalComments: 4, hasMore: true, nextCursor: 'x',
    }),
    'GET /campaigns/1/characters': () => [Character.parse({ id: 4, name: '4', ownerUserId: '1', ...own })],
  });
  expect(await screen.findByText('عرض ردود أخرى: 2')).toBeTruthy();
  expect(screen.getByText('عدّله 5')).toBeTruthy();
  // The server does not always know who it was. A number would say nothing.
  expect(screen.getByText('عدّله سيد لعبة')).toBeTruthy();
  await press('رد');
  await screen.findAllByRole('checkbox', { name: 'بلسان الشخصية' }).then(([box]) => fireEvent.click(box));
  expect(screen.getByLabelText(/^المتحدث/)).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button', { name: 'تعديل' })[0]);
  expect(englishWords()).toEqual([]);
});

test('uploading a picture, and the wrong kind of file', async () => {
  const errors: string[] = [];
  const { container } = (() => { serve({}); return renderAs('dm', <><ImageUpload campaignId={1} kind="portrait" onUploaded={() => {}} onError={(message) => errors.push(message)} /><MapUploadButton campaignId={1} hasMap onPick={() => {}} onRemove={() => {}} /></>); })();
  fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [new File(['1'], '1.txt', { type: 'text/plain' })] } });
  expect(errors).toEqual(['نوع الملف غير مدعوم. استخدم: image/png, image/jpeg, image/webp.']);
  expect(englishWords()).toEqual([]);
});
