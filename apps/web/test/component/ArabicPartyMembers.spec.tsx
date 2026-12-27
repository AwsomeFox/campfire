/** The party page and the page with members and invites, read in Arabic. They used to stay English. */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { Campaign, CampaignMember, Character, GuestDmGrant } from '@campfire/schema';
import i18n from '../../src/i18n';
import { localeController } from '../../src/i18n/locale';
import { CampaignAccessProvider } from '../../src/app/CampaignAccessContext';
import { CampaignProvider } from '../../src/app/CampaignContext';
import MembersPage from '../../src/features/admin/MembersPage';
import PartyPage from '../../src/features/characters/PartyPage';
import { AT, renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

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
  return [root.textContent ?? '', ...named].join('\n')
    .replaceAll(Intl.DateTimeFormat().resolvedOptions().timeZone, '')
    // The last two are common words, translated together with the first pages (#2500).
    .replace(/More actions|\bClose\b|Campfire|D&D Beyond|D&D 5e|\bQR\b|PNG|Shift/g, '')
    .match(/[A-Za-z]{2,}/g) ?? [];
}

const own = { campaignId: 1, createdAt: AT, updatedAt: AT };
const hero = (id: number, over: object = {}) => Character.parse({ id, name: String(id), hpMax: 20, hpCurrent: 10, level: 1, className: '-', ownerUserId: '1', ...own, ...over });
const seat = (id: number, over: object) => CampaignMember.parse({ id, userId: id, username: String(id), displayName: '', disabled: false, characterId: null, ...own, ...over });
const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

function open(ui: ReactElement, path: string, role: 'dm' | 'player', heroes: Character[]) {
  serve({
    'GET /campaigns': () => [Campaign.parse({ id: 1, name: '1', createdAt: AT, updatedAt: AT })],
    'GET /campaigns/1': () => Campaign.parse({ id: 1, name: '1', createdAt: AT, updatedAt: AT }),
    'GET /campaigns/1/characters': () => heroes,
    'GET /campaigns/1/characters/roster': () => heroes,
    'GET /campaigns/1/members': () => [seat(1, { role, characterId: 1 }), seat(2, { role: 'dm', primaryOwner: true, aiExternalUseConsent: true }), seat(3, { role: 'viewer', disabled: true })],
    'GET /campaigns/1/invites': () => [
      { id: 7, campaignId: 1, code: '1', role: 'player', createdByUserId: 2, expiresAt: soon(3), maxUses: 5, useCount: 2, createdAt: AT, updatedAt: AT },
      { id: 8, campaignId: 1, code: '2', role: 'viewer', createdByUserId: 2, expiresAt: soon(100), maxUses: null, useCount: 3, createdAt: AT, updatedAt: AT },
    ],
    'GET /campaigns/1/members/grants': () => [GuestDmGrant.parse({ id: 1, granteeUserId: 3, grantedByUserId: 2, username: '3', displayName: '', scopes: ['dm'], startsAt: AT, expiresAt: soon(2), revokedAt: null, handedBackAt: null, ...own })],
    'GET /campaigns/1/export/me/preview': () => ({ manifest: { counts: { characters: 1, notes: 1, comments: 1, proposals: 1, rsvps: 1, diceRolls: 1, revisions: 1, auditActions: 1 }, excludedReason: '' } }),
    'POST /campaigns/1/characters/rest/preview': () => ({
      previewToken: '1', runningCombatantCharacterIds: [], failures: [],
      characters: [{
        characterId: 1, name: '1', hp: { before: 0, after: 20, tempBefore: 0, tempAfter: 0 }, deathState: { before: 'dying', after: 'none' },
        hitDiceSpent: 0, hitDiceRolls: [], conditionsCleared: ['Poisoned'], conditionsKept: [], resources: {}, spellSlots: {},
      }],
    }),
  });
  renderAs(role, (
    <CampaignProvider><CampaignAccessProvider campaignId={1}>
      <Routes><Route path="/c/:campaignId/*" element={ui} /></Routes>
    </CampaignAccessProvider></CampaignProvider>
  ), path);
}

test('the party page: cards, XP, rest and the way to the Trash', async () => {
  open(<PartyPage />, '/c/1/party', 'dm', [hero(1, { xp: 900, conditions: ['Poisoned'] }), hero(2, { className: '', status: 'dead', hpMax: 0, hpCurrent: 0 })]);
  expect(await screen.findByText(/الفئة غير محددة · المستوى 1/)).toBeTruthy();
  expect(screen.getByText('⬆ رفع المستوى')).toBeTruthy();
  expect(screen.getByText('مسموم')).toBeTruthy();
  // Current first, as on the home page of the campaign.
  expect(screen.getByText('10 / 20').getAttribute('dir')).toBe('ltr');
  fireEvent.click(screen.getAllByRole('button', { name: /إجراءات «1»/ })[0]);
  fireEvent.click(screen.getByRole('menuitem', { name: 'نقل إلى المحذوفات…' }));
  expect(within(await screen.findByRole('dialog')).getByText(/تحتفظ المواجهات/)).toBeTruthy();
  expect(englishWords()).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'إلغاء' }));

  fireEvent.click(screen.getByRole('button', { name: '✦ منح نقاط خبرة' }));
  expect(await screen.findByRole('button', { name: 'منح نقاط الخبرة، المستفيدون: 1' })).toBeTruthy();
  expect(englishWords()).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'إلغاء' }));

  fireEvent.click(screen.getByRole('button', { name: 'راحة المجموعة' }));
  fireEvent.click(await screen.findByRole('radio', { name: 'راحة قصيرة' }));
  expect(screen.getByLabelText('نرد حياة «1»')).toBeTruthy();
  expect(englishWords()).toEqual([]);

  fireEvent.click(screen.getByRole('radio', { name: 'راحة طويلة' }));
  fireEvent.click(screen.getByRole('button', { name: 'معاينة الراحة' }));
  expect(await screen.findByText(/رميات الموت تحتضر ← لا شيء؛ الحالات المزالة: مسموم؛/)).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('an empty party opens the form for a new character', async () => {
  open(<PartyPage />, '/c/1/party', 'player', []);
  expect(await screen.findByRole('heading', { name: 'شخصية جديدة' })).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: /ورقة فارغة/ }));
  expect(screen.getByLabelText('اسم الشخصية')).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('several imported attacks are counted in Arabic', () => {
  // 3 has a plural form of its own in Arabic; without a text for it the English one was shown.
  for (const key of ['actionsCount', 'spellsCount', 'entriesOmitted']) {
    for (const count of [1, 2, 3, 11, 100]) expect(i18n.t(`characters.ddbImport.${key}`, { count })).not.toMatch(/[a-z]{2}/);
  }
});

test('members and invites, as a DM', async () => {
  open(<MembersPage />, '/c/1/members', 'dm', [hero(1)]);
  await within(await screen.findByTestId('invite-card')).findAllByText('المتبقي 3 من 5', { exact: false });
  await screen.findByText('إدارة اللعب كسيد لعبة', { selector: '.text-muted' });
  expect(englishWords()).toEqual([]);

  fireEvent.click(screen.getByRole('button', { name: '+ إضافة عضو' }));
  expect(await screen.findByRole('dialog', { name: 'إضافة عضو' })).toBeTruthy();
  expect(englishWords()).toEqual([]);
});

test('your own data, as a player', async () => {
  open(<MembersPage />, '/c/1/members', 'player', []);
  fireEvent.click(await screen.findByRole('button', { name: 'مغادرة الحملة…' }));
  expect(await screen.findByRole('dialog')).toBeTruthy();
  await screen.findByText('الشخصيات: 1');
  expect(englishWords()).toEqual([]);
});
