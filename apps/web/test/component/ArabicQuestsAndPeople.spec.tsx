/** Quests, the characters of the world and factions, read in Arabic. They used to stay English. */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { Campaign, Faction, Npc, Quest } from '@campfire/schema';
import i18n from '../../src/i18n';
import { localeController } from '../../src/i18n/locale';
import { parseLocalizedInteger } from '../../src/lib/i18nNumbers';
import { CampaignAccessProvider } from '../../src/app/CampaignAccessContext';
import { CampaignProvider } from '../../src/app/CampaignContext';
import FactionListPage from '../../src/features/factions/FactionListPage';
import FactionPage from '../../src/features/factions/FactionPage';
import NpcListPage from '../../src/features/npcs/NpcListPage';
import NpcPage from '../../src/features/npcs/NpcPage';
import QuestListPage from '../../src/features/quests/QuestListPage';
import QuestPage from '../../src/features/quests/QuestPage';
import { AT, refuse, renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

// Parts that every page of the world shares; they are translated on their own.
vi.mock('../../src/components/NotesRail', () => ({ NotesRail: () => null }));
vi.mock('../../src/components/RevisionHistoryPanel', () => ({ RevisionHistoryPanel: () => null }));
vi.mock('../../src/components/ImageUpload', () => ({ ImageUpload: () => null }));
vi.mock('../../src/features/ai-portrait/AiPortraitWizard', () => ({ AiPortraitButton: () => null }));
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
  return [root.textContent ?? '', ...named].join('\n').replace(/Markdown|50 GP|PDF|Enter|Escape/g, '').replaceAll(AT, '').match(/[A-Za-z]{2,}/g) ?? [];
}

const own = { campaignId: 1, createdAt: AT, updatedAt: AT };
const objectives = [{ id: 1, questId: 5, text: '1', done: true, sortOrder: 0 }, { id: 2, questId: 5, text: '2', done: false, sortOrder: 1 }];
const quest = (id: number, over: object = {}) => ({ ...Quest.parse({ id, title: String(id), ...own, ...over }), objectiveProgress: { completed: 1, total: 2 }, nextObjective: { id: 2, text: '2' } });
const npc = (id: number, over: object = {}) => Npc.parse({ id, name: String(id), ...own, ...over });
const faction = (id: number, over: object = {}) => ({ ...Faction.parse({ id, name: String(id), ...own, ...over }), members: [npc(7)], referencedInSessions: [{ id: 3, number: 3, title: '' }] });

function open(ui: ReactElement, path: string, route: string, role: 'dm' | 'player' = 'dm', more: Parameters<typeof serve>[0] = {}) {
  serve({
    'GET /campaigns': () => [Campaign.parse({ id: 1, name: '1', status: 'active', createdAt: AT, updatedAt: AT })],
    'GET /campaigns/1/quests': () => [quest(5, { status: 'active', hidden: true, reward: '9' }), quest(6, { parentId: 5, giverNpcId: 7 })],
    'GET /campaigns/1/quests/changes': () => ({ since: '2025-01-01T00:00:00.000Z', quests: [quest(5)] }),
    'GET /quests/5': () => ({ ...quest(5, { status: 'active', hidden: true, giverNpcId: 7 }), objectives, linkedEncounters: [{ id: 1, name: '1', status: 'ended' }], referencedInSessions: [{ id: 3, number: 3, title: '' }] }),
    'GET /campaigns/1/npcs': () => [npc(7, { hidden: true, dmSecret: '1', locationId: 1 })],
    'GET /npcs/7': () => npc(7, { hidden: true, role: '1' }),
    'GET /campaigns/1/factions': () => [faction(8, { hidden: true, dmSecret: '1', standing: 'friendly', reputation: 12 })],
    'GET /factions/8': () => faction(8, { standing: 'hostile', reputation: -8, goals: '1' }),
    ...more,
  });
  renderAs(role, <CampaignProvider><CampaignAccessProvider campaignId={1}><Routes><Route path={`/c/:campaignId/${route}`} element={ui} /></Routes></CampaignAccessProvider></CampaignProvider>, `/c/1/${path}`);
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

test('the list of quests', async () => {
  open(<QuestListPage />, 'quests', 'quests');
  expect(await screen.findByText('الأهداف المنجزة: 1 من 2')).toBeTruthy();
  expect(screen.getByText(/تغيّر منذ جلستك الأخيرة .*: مهمة واحدة\./)).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('one quest: reading, revealing, editing and deleting', async () => {
  open(<QuestPage />, 'quests/5', 'quests/:questId');
  expect(await screen.findByRole('button', { name: 'تعديل الهدف «1»' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '→ العودة إلى المهام' })).toBeTruthy();
  expect(screen.getByText('الجلسة 3')).toBeTruthy();
  press('كشف للاعبين');
  expect((await screen.findAllByText('هدف:')).length).toBe(2);
  expect(englishWords()).toEqual([]);
  press('إلغاء');
  press('✎ تعديل المهمة');
  expect(screen.getByLabelText('المهمة الرئيسية')).toBeTruthy();
  press('حذف');
  expect(await screen.findByRole('dialog', { name: 'هل تريد حذف «5»؟' })).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('a new quest asks who may see it', async () => {
  open(<QuestPage />, 'quests/new', 'quests/:questId');
  fireEvent.click(await screen.findByRole('radio', { name: /ظاهر للاعبين/ }));
  expect(screen.getByRole('note').textContent).toMatch(/سيراه اللاعبون فور إنشائه/);
  press('إنشاء المهمة');
  expect(screen.getAllByText('تحتاج المهمة إلى عنوان.').length).toBeGreaterThan(0);
  expect(englishWords()).toEqual([]);
});

test('the characters of the world, and an empty list for a player', async () => {
  open(<NpcListPage />, 'npcs', 'npcs');
  fireEvent.click(await screen.findByRole('button', { name: '+ شخصية غير لاعبة جديدة' }));
  expect(screen.getByLabelText('دور الشخصية غير اللاعبة')).toBeTruthy();
  expect(englishWords()).toEqual([]);
  cleanup();
  open(<NpcListPage />, 'npcs', 'npcs', 'player', { 'GET /campaigns/1/npcs': () => [] });
  expect(await screen.findByText('لم يضف سيد اللعبة شخصيات غير لاعبة بعد.')).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('one character of the world: the DM edits, a player suggests', async () => {
  open(<NpcPage />, 'npcs/7', 'npcs/:npcId');
  expect(await screen.findByText('آخر ظهور')).toBeTruthy();
  expect(await screen.findByText('6')).toBeTruthy();
  expect(englishWords()).toEqual([]);
  fireEvent.click(await screen.findByRole('button', { name: '✎ تعديل' }));
  expect(screen.getByText(/المحتوى كله، لا السر وحده/)).toBeTruthy();
  press('حذف الشخصية غير اللاعبة');
  expect(englishWords()).toEqual([]);
  cleanup();
  open(<NpcPage />, 'npcs/7', 'npcs/:npcId', 'player');
  fireEvent.click(await screen.findByRole('button', { name: '✎ اقتراح تعديل' }));
  expect(screen.getByRole('button', { name: 'اقتراح على سيد اللعبة' })).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('factions: the number keeps its sign in front', async () => {
  open(<FactionListPage />, 'factions', 'factions');
  // Without the invisible mark, right-to-left text shows "12+".
  expect((await screen.findByText(/ودود/)).textContent).toBe('ودود · \u200E+12');
  fireEvent.click(await screen.findByRole('button', { name: '+ فصيل جديد' }));
  expect(englishWords()).toEqual([]);
  cleanup();
  open(<FactionPage />, 'factions/8', 'factions/:factionId');
  expect((await screen.findByText('-8')).getAttribute('dir')).toBe('ltr');
  expect(englishWords()).toEqual([]);
  fireEvent.click(await screen.findByRole('button', { name: '✎ تعديل' }));
  fireEvent.change(screen.getByLabelText(/السمعة/), { target: { value: '-200' } });
  expect(screen.getAllByText('يجب ألا يقل عن \u200E-100.').length).toBeGreaterThan(0);
  press('حذف الفصيل');
  expect(within(await screen.findByRole('dialog')).getByText(/تبقى روابط أعضائه/)).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('two people saved the same character or faction: the way out is in Arabic', async () => {
  open(<NpcPage />, 'npcs/7', 'npcs/:npcId', 'dm', { 'PATCH /npcs/7': () => refuse(409, 'This was changed by someone else') });
  fireEvent.click(await screen.findByRole('button', { name: '✎ تعديل' }));
  press('حفظ');
  expect(await screen.findByText(/^تغيّرت هذه الشخصية بعد أن فتحتها/)).toBeTruthy();
  expect(englishWords()).toEqual([]);
  cleanup();
  open(<FactionPage />, 'factions/8', 'factions/:factionId', 'dm', { 'PATCH /factions/8': () => refuse(409, 'This was changed by someone else') });
  fireEvent.click(await screen.findByRole('button', { name: '✎ تعديل' }));
  press('حفظ');
  expect(await screen.findByText(/^تغيّر هذا الفصيل بعد أن فتحته/)).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('a page that is gone', async () => {
  open(<NpcPage />, 'npcs/7', 'npcs/:npcId', 'dm', { 'GET /npcs/7': () => refuse(404) });
  expect(await screen.findByText('الشخصية غير اللاعبة غير موجودة')).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('every word for a wrong number', () => {
  for (const [raw, bounds] of [['x', {}], ['1.5', {}], ['1', { min: 2 }], ['3', { max: 2 }]] as const) {
    const result = parseLocalizedInteger(raw, 'en', bounds);
    expect(result.ok ? 'x' : result.error).toMatch(/^[^A-Za-z]+$/);
  }
});
