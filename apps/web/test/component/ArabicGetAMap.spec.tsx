/** The box "Get a map" and the AI drafts, read in Arabic. All of their texts used to stay English. */
import { cleanup, configure, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { CoDmDraftTarget } from '@campfire/schema';
import i18n from '../../src/i18n';
import { localeController } from '../../src/i18n/locale';
import getMapEn from '../../src/i18n/locales/en/getMap.json';
import aiMapEn from '../../src/i18n/locales/en/aiMap.json';
import { GetAMapPanel } from '../../src/components/GetAMapPanel';
import { DraftWithAiButton } from '../../src/features/ai-dm/DraftWithAiButton';
import { OPEN_MAP_SOURCES } from '../../../server/src/modules/maps/map-sources';
import { refuse, renderAs, serve, type Routes } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

// Whether a DM may use it has its own rules and tests.
vi.mock('../../src/features/ai-dm/useDraftWithAiAvailable', () => ({ useDraftWithAiAvailable: () => true }));

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 10_000 });
const speak = async (language: 'ar' | 'en') => { localeController.setPreference(language); await i18n.changeLanguage(language); };
beforeAll(installBrowserStubs);
beforeEach(async () => {
  localStorage.clear();
  vi.stubGlobal('open', vi.fn());
  vi.stubGlobal('Image', class { onload = () => {}; naturalWidth = 64; naturalHeight = 64; set src(_: string) { queueMicrotask(() => this.onload()); } });
  URL.createObjectURL = () => 'blob:x';
  URL.revokeObjectURL = () => {};
  await speak('ar');
});
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await speak('en');
});

/** Every text, hint and name that still holds an English word. Names of sites and what a person typed are none. */
function englishTexts(): string[] {
  const texts = [...document.body.querySelectorAll('*')].flatMap((el) => [
    ...[...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? ''),
    ...['aria-label', 'placeholder', 'title', 'alt'].map((name) => el.getAttribute(name) ?? ''),
  ]);
  const names = /\u2068[^\u2069]*\u2069|Watabou — (One Page Dungeon|Medieval Fantasy City|Village)|donjon — Fantasy Maps|One Page Dungeon Contest|CC-BY-SA|Campfire|PDF|https:\/\//g;
  return [...new Set(texts.filter((text) => /[A-Za-z]{2,}/.test(text.replace(names, ''))))];
}
const press = async (name: string | RegExp, scope: HTMLElement = document.body) => fireEvent.click((await within(scope).findAllByRole('button', { name }))[0]!);

const seat = { 'GET /campaigns/1/ai-dm': () => ({ campaignId: 1, mode: 'co_dm', enabled: true, tokenBudget: 9, tokensUsed: 0 }) };
const map = (kind: string, roomCount: number) => ({ kind, size: 'medium', seed: 's1', widthCells: 20, heightCells: 30, roomCount, svg: '<svg/>' });
function openBox(routes: Routes = {}) {
  serve({
    ...seat,
    'GET /campaigns/1/maps/sources': () => OPEN_MAP_SOURCES,
    'POST /campaigns/1/maps/generate/preview': () => map('dungeon', 5),
    ...routes,
  });
  renderAs('dm', <GetAMapPanel campaignId={1} onImported={() => {}} onGenerate={async () => { throw new Error('no'); }} />);
}

describe('Get a map', () => {
  test('the list of sources, a map brought back from a site, and one imported with its author', async () => {
    openBox();
    fireEvent.click(await screen.findByTestId('get-a-map-toggle'));
    expect(await screen.findByText(/مولّد زنزانات من صفحة واحدة/)).toBeTruthy();
    expect(englishTexts()).toEqual([]);

    fireEvent.click(screen.getByTestId('open-generator-donjon-fantasy-maps'));
    expect(englishTexts()).toEqual([]);
    const stage = (file: File) => fireEvent.change(screen.getByTestId('generator-file-input-donjon-fantasy-maps'), { target: { files: [file] } });
    const big = new File(['x'], '1.png', { type: 'image/png' });
    Object.defineProperty(big, 'size', { value: 40 * 1024 * 1024 });
    for (const [file, problem] of [
      [new File(['x'], '1.pdf', { type: 'application/pdf' }), /لا يستطيع Campfire استيراد/],
      [big, /والحد الأقصى 32.0 ميغابايت/],
      [new File([], '1.png', { type: 'image/png' }), /هذا الملف فارغ/],
      [new File(['x'], '1.png', { type: 'image/png' }), /64×64 بكسل فقط/],
    ] as const) {
      stage(file);
      expect((await screen.findByTestId('generator-problem-donjon-fantasy-maps')).textContent).toMatch(problem);
      expect(englishTexts().filter((text) => text !== file.name)).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: 'اختيار ملف آخر' }));
    }

    await press('استيراد خريطة نزّلتها…');
    expect(screen.getByLabelText(/عنوان الخريطة/)).toBeTruthy();
    expect(englishTexts()).toEqual([]);
  });

  test.each([map('dungeon', 5), map('dungeon', 1), map('cave', 0)])('a generated map ($kind, $roomCount rooms)', async (generated) => {
    openBox({ 'POST /campaigns/1/maps/generate/preview': () => generated });
    fireEvent.click(await screen.findByTestId('generate-map-toggle'));
    await screen.findByTestId('generate-map-preview');
    await press(/خيارات متقدمة/);
    // The seed stands in an element of its own.
    expect(englishTexts()).toEqual([]);
    fireEvent.click(screen.getByTestId('generate-map-use'));
    expect(await screen.findByText('تعذّر إرفاق الخريطة.')).toBeTruthy();
    expect(englishTexts()).toEqual([]);
  });

  test('the server and the page describe the sources in the same English words', () => {
    const said = getMapEn.getMap.source as Record<string, { description: string; license?: string }>;
    for (const { id, description, license, goodFor } of OPEN_MAP_SOURCES) {
      expect(said[id]!.description, id).toBe(description);
      // A licence without words of its own is shown as the server gives it; the first one is never shown.
      if (said[id]!.license) expect(said[id]!.license, id).toBe(license);
      for (const tag of goodFor) expect(getMapEn.getMap.goodFor, id).toHaveProperty([tag], tag);
    }
  });
});

describe('a map from the AI', () => {
  const server = aiMapEn.aiMap.server;
  const readiness = (over: object = {}) => ({
    method: 'procedural-blueprint', cost: { imageCount: 0 }, capabilities: { imageGeneration: false }, gridLikely: true, doorsLikely: false, corridorsLikely: false,
    warnings: [server.noDoors.replace('{{kind}}', 'cave'), server.conceptWill, server.rasterGrid, server.noImage], moderation: { flagged: true }, ...over,
  });
  const preview = (id: string, label: string, warnings: string[] = []) => ({ id, method: 'procedural-blueprint', svg: '<svg/>', mime: 'image/svg+xml', width: 1, height: 1, seed: id, provenance: { label }, warnings });
  const job = (over: object = {}) => ({ id: '1', status: 'succeeded', method: 'procedural-blueprint', previews: [], externalInstructions: [], error: null, ...over });

  test.each([
    ['maps', job({ previews: [
      preview('a', server.imageModel.replace('{{provider}}', 'openai').replace('{{model}}', 'm-1'), [server.raster]),
      preview('b', server.informed.replace('{{provider}}', 'openai')), preview('c', server.drawn, [server.conceptShown]),
    ] })],
    ['steps to take elsewhere', job({ method: 'external-instructions', externalInstructions: [server.noDrawing, server.optionA, server.optionB, server.optionC.replace('{{brief}}', 'a cave')] })],
    ['a refusal', job({ status: 'failed', error: server.moderated })],
    ['AI that is off', job({ status: 'failed', error: server.aiOff })],
  ])('the questions, the costs and the answer: %s', async (_, answer) => {
    openBox({ 'POST /campaigns/1/ai-maps/readiness': () => readiness(), 'POST /campaigns/1/ai-maps': () => answer });
    fireEvent.click(await screen.findByTestId('ai-map-toggle'));
    const box = within(await screen.findByRole('dialog', { name: 'توليد خريطة بالذكاء الاصطناعي' }));
    fireEvent.change(box.getAllByRole('textbox')[0]!, { target: { value: '1' } });
    fireEvent.click(box.getByRole('button', { name: 'فحص التكلفة والجاهزية' }));
    await screen.findByTestId('ai-map-readiness');
    expect(englishTexts()).toEqual([]);
    fireEvent.click(box.getByRole('button', { name: 'توليد 2' }));
    await box.findByRole('button', { name: 'توليد من جديد' });
    expect(englishTexts()).toEqual([]);
  });
});

describe('a draft from the AI', () => {
  test.each(CoDmDraftTarget.options)('%s', async (target) => {
    serve({
      ...seat,
      'POST /campaigns/1/ai-dm/draft': () => ({
        proposalIds: [1, 2], proposals: [{ id: 1, entityType: target === 'recap' ? 'session' : target, payload: { name: 'Aria' } }], tokensUsed: 5, budgetRemaining: 4, provider: 'openai', model: 'm-1',
      }),
    });
    renderAs('dm', <DraftWithAiButton campaignId={1} target={target} />);
    await press('صياغة مسودة بالذكاء الاصطناعي');
    const more = screen.queryByRole('button', { name: /^زيادة العدد/ });
    if (more) fireEvent.click(more);
    expect(englishTexts()).toEqual([]);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '1' } });
    await press(/^صياغة (?!مسودة)/);
    expect(await screen.findByText('أُرسلت مقترحات معلّقة لمراجعتها، وعددها 2.')).toBeTruthy();
    expect(englishTexts()).toEqual([]);
  });

  test('a rewrite, and an AI that cannot be reached', async () => {
    serve({ ...seat, 'POST /campaigns/1/ai-dm/draft': () => { throw new Error('down'); } });
    renderAs('dm', <DraftWithAiButton campaignId={1} target="arc" entityId={3} currentContent={{ title: '1', prose: '2' }} />);
    await press('صياغة مسودة بالذكاء الاصطناعي');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.change(screen.getByLabelText('ما تريد تغييره'), { target: { value: '1' } });
    expect(englishTexts()).toEqual([]);
    await press('إرسال مقترح التعديل');
    expect(await screen.findByText(/تعذّر/)).toBeTruthy();
    expect(englishTexts()).toEqual([]);
  });

  test('a server that says no', async () => {
    serve({ ...seat, 'POST /campaigns/1/ai-dm/draft': () => refuse(403, '1') });
    renderAs('dm', <DraftWithAiButton campaignId={1} target="npc" />);
    await press('صياغة مسودة بالذكاء الاصطناعي');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '1' } });
    await press(/^صياغة شخصية/);
    await waitFor(() => expect(screen.getByRole('link', { name: 'فتح إعدادات سيد اللعبة بالذكاء الاصطناعي ←' })).toBeTruthy());
    expect(englishTexts()).toEqual([]);
  });
});
