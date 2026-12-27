/** The page where a group plays with the AI, read in Arabic by a player and by the DM. Much of it used to stay English. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, configure, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { Route, Routes } from 'react-router-dom';
import { AiDmReadiness, EncounterWithCombatants, type Role } from '@campfire/schema';
import i18n from '../../src/i18n';
import { localeController } from '../../src/i18n/locale';
import aiStoryEn from '../../src/i18n/locales/en/aiStory.json';
import AiTablePage from '../../src/features/ai-dm/AiTablePage';
import { AiSetupChecklist } from '../../src/features/ai-dm/AiSetupChecklist';
import { rulesAnswerText, serverStoryText } from '../../src/features/ai-dm/serverStoryText';
import { resolveToolActivity, toolActivityText } from '../../src/features/ai-dm/toolActivity';
import { AT, refuse, renderAs, serve, type Routes as ServerRoutes } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 10_000 });
const speak = async (language: 'ar' | 'en') => { localeController.setPreference(language); await i18n.changeLanguage(language); };
const serverSource = (file: string) => readFileSync(resolve(__dirname, '../../../server/src/modules', file), 'utf8');
beforeAll(installBrowserStubs);
beforeEach(async () => { localStorage.clear(); await speak('ar'); });
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await speak('en');
});

/**
 * Every text, hint and name on the page that still holds an English word. Names, and what people and
 * the AI wrote, stand between the marks U+2068 and U+2069 or are listed here.
 */
function englishTexts(): string[] {
  const texts = [...document.body.querySelectorAll('*:not(pre, pre *)')].flatMap((el) => [
    ...[...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? ''),
    ...['aria-label', 'placeholder', 'title', 'alt'].map((name) => el.getAttribute(name) ?? ''),
  ]);
  const names = /\u2068[^\u2069]*\u2069|Runa|Aria|Goblin|Ctrl|Enter|Campfire|AI_CONFIG_KEY|MCP/g;
  return [...new Set(texts.filter((text) => /[A-Za-z]{2,}/.test(text.replace(names, ''))))];
}

const session = {
  campaignId: 1, status: 'idle', state: 'running', phase: 'active', scene: null as string | null, lastNarration: null, collaborative: false,
  lastTurnAt: null, turnCount: 3, stuck: null, levers: [] as string[], actingDm: null as unknown, vote: null as unknown, takeoverRequestedBy: null as string | null,
};
const fight = EncounterWithCombatants.parse({ id: 1, campaignId: 1, name: 'Goblin', status: 'running', combatants: [], createdAt: AT, updatedAt: AT });

function open(role: Role, over: Partial<typeof session> & object = {}, routes: ServerRoutes = {}) {
  const server = serve({
    'GET /campaigns/1/ai-dm': () => ({ campaignId: 1, mode: 'driver', enabled: true, tokenBudget: 1000, tokensUsed: 200 }),
    'GET /campaigns/1/ai-dm/session': () => ({ ...session, ...over }),
    'GET /campaigns/1/safety': () => ({ active: false }),
    'GET /campaigns/1/ai-dm/transcript': () => ({ items: [], nextCursor: null, hasMore: false }),
    'GET /campaigns/1/ai-dm/readiness': () => null,
    'GET /campaigns/1/ai-dm/collaborative': () => ({ enabled: true }),
    'GET /campaigns/1/encounters': () => [fight],
    'GET /encounters/1': () => fight,
    ...routes,
  });
  renderAs(role, <Routes><Route path="/c/:campaignId/table" element={<AiTablePage />} /></Routes>, '/c/1/table');
  return server;
}
const story = () => screen.findByRole('log', { name: 'قصة الطاولة' });
const press = (name: string | RegExp, scope: HTMLElement = document.body) =>
  fireEvent.click(within(scope).getAllByRole('button', { name })[0]!);

let seq = 0;
const row = (kind: string, payload: object, more: object = {}) => {
  seq += 1;
  return { campaignId: 1, kind, seq, eventId: `e${seq}`, actorUserId: null, actorName: null, clientRef: null, turnId: null, payload, at: AT, ...more };
};
const control = (name: string, payload: object = {}, more: object = {}) => row('control', { control: name, ...payload }, more);
const page = (items: unknown[]) => ({ items, nextCursor: null, hasMore: false });

describe('the AI table', () => {
  test('a player at a quiet table, with the box and the quick requests', async () => {
    open('player', { scene: '1' });
    expect(await screen.findByText('الطاولة هادئة')).toBeTruthy();
    await screen.findByText('القتال جارٍ');
    press('المزيد من أدوات الطاولة');
    expect(englishTexts()).toEqual([]);
  });

  test('a viewer, and a session that is over', async () => {
    open('viewer', { phase: 'ended' });
    expect((await screen.findByTestId('ai-phase-note')).textContent).toContain('انتهت هذه الجلسة');
    expect(englishTexts()).toEqual([]);
  });

  test('every kind of line in the story, also in what is read aloud', async () => {
    const turn = (turnId: string, stopReason: string, more: object = {}) => [
      row('narration', { text: '1' }, { turnId }),
      row('turn.ended', { stopReason, steps: 2, tokensUsed: 5, budgetRemaining: 1234, ...more }, { turnId }),
    ];
    const lines = [
      row('player.action', { text: '1', characterName: 'Aria' }, { actorName: 'Runa' }),
      row('player.action', { text: '2', unread: 'dropped' }, { actorName: 'Runa' }),
      ...turn('a', 'complete'),
      ...turn('b', 'provider_error', { tokensUsageUnknown: true, errorMessage: 'The AI provider failed or stalled mid-response.' }),
      row('tool', { name: 'roll_dice' }),
      row('tool', { name: 'update_combatant', isError: true, encounterId: 9 }),
      row('tool', { name: 'upsert_npc', proposed: true }),
      ...['waiting', 'applied', 'rejected', 'failed', 'unknown'].map((outcome) => row('tool', { name: 'award_xp', pendingConfirmation: true, outcome })),
      ...['opened', 'cast', 'resolved'].map((action) => row('vote', { action, kind: 'pause' })),
      control('stuck', { reason: 'loop', detail: 'The AI repeated its previous narration verbatim (looping).' }),
      control('stuck', { reason: 'content_withheld', detail: aiStoryEn.aiStory.server.withheld }),
      control('recovered'), control('paused'), control('resumed'), control('takeover', { action: 'requested' }, { actorName: 'Runa' }),
      control('takeover', { action: 'granted' }), control('takeover', { action: 'handback' }),
      ...['greeting', 'active', 'wrap_up', 'ended', 'intermission'].map((phase) => control('phase', { phase })),
      ...['greeting', 'active', 'wrap_up', 'ended'].map((interrupted) => control('phase_interrupted', { interrupted })),
      control('collaborative'), control('collaborative_ended'), control('retry', {}, { actorName: 'Runa' }), control('retry', { text: '1', dmOnly: true }),
      control('dispute', { objection: '1' }), control('emergency-pause'), control('safety_hold'), control('safety_hold_released'),
      control('vote_expired_on_restart'), control('waits_for_players'), control('something_new'),
      row('turn.cancelled', { stopReason: 'cancelled' }),
    ];
    const server = open('player', {}, { 'GET /campaigns/1/ai-dm/transcript': () => page([row('narration', { text: '0' }, { turnId: 'old' })]) });
    await story();
    await waitFor(() => expect(server.listening()).toBe(true));
    for (const event of lines) await server.live({ type: 'transcript', event });
    await waitFor(() => expect(screen.getByTestId('ai-narration-log').textContent).toContain('ينتظر الذكاء الاصطناعي اللاعبين'));
    expect(englishTexts()).toEqual([]);
  });

  test('the DM with changes, suggestions and unproven claims to look at', async () => {
    const wait = (id: string, tool: string, args: object, more: object = {}) => ({
      id, tool, args, toolCallId: id, profile: 'live', policy: 'confirm', requestedAt: AT, actor: 'a', triggeredBy: 'u', turnNumber: 2, ...more,
    });
    const claim = (id: number, reason: string, more: object = {}) => ({
      id, campaignId: 1, turn: 1, claimIndex: 0, kind: 'canon', claimText: '1', status: 'unsupported', reason, provider: '', model: '', createdAt: AT,
      correction: null, correctedBy: null, correctedAt: null,
      citations: [{ type: 'npc', id: 3, status: 'unsupported', reason: 'not_retrieved' }, { type: 'encounter', id: 0, status: 'unsupported', reason: 'ok', redacted: true }],
      ...more,
    });
    open('dm', {}, {
      'GET /campaigns/1/ai-dm/tool-confirmations': () => [
        wait('1', 'update_character_hp', { characterId: 3, delta: -7, extra: 1 }, { names: { characterId: { name: 'Aria' } } }),
        wait('2', 'roll_death_save', {}),
        wait('3', 'end_encounter', {}, { mayHaveHappened: true, turnNumber: 3 }),
      ],
      'GET /campaigns/1/ai-dm/grounding': () => [
        claim(1, 'no_citation'), claim(2, 'malformed_id', { kind: 'rule' }), claim(3, 'false_application_claim', { kind: 'narration' }),
        claim(4, 'retrieval_failed', { status: 'corrected', correction: '1' }), claim(5, 'block_malformed'), claim(6, 'unknown_source_type'),
      ],
    });
    await waitFor(() => expect(document.body.textContent).toContain('إلحاق 7 ضرر'));
    press(/أقوال للذكاء الاصطناعي/);
    document.querySelectorAll('details').forEach((el) => { el.open = true; });
    expect(englishTexts()).toEqual([]);
    press('المزيد من أدوات الطاولة');
    expect(englishTexts()).toEqual([]);
  });

  const LEVERS = ['retry', 'continue_without_ai', 'nudge', 'flag', 'vote', 'rules_lookup'];
  test('an AI that is stuck, and each way to help it', async () => {
    open('player', {
      state: 'awaiting_players', levers: LEVERS,
      stuck: { reason: 'provider_error', detail: 'The AI provider failed or stalled mid-response.', since: AT, turn: 3 },
    } as never);
    expect(await screen.findByText('تعطّل مزوّد الذكاء الاصطناعي أو توقف أثناء الرد.')).toBeTruthy();
    expect(englishTexts()).toEqual([]);
    press('المزيد من أدوات الطاولة');
    for (const [lever, form] of [
      ['توجيه', 'توجيه الذكاء الاصطناعي'], ['الاعتراض على حكم', 'الاعتراض على الحكم'], ['طلب تصويت', 'إلغاء الحكم'], ['البحث في القواعد', 'بحث'],
    ] as const) {
      fireEvent.click(await screen.findByRole('button', { name: lever }));
      await screen.findAllByRole('button', { name: form });
      expect(englishTexts(), lever).toEqual([]);
      press('إلغاء');
    }
  });

  test('a vote and a request to take over', async () => {
    open('dm', {
      levers: LEVERS, takeoverRequestedBy: '2',
      vote: { id: 'v', kind: 'override', openedBy: '2', openedAt: AT, threshold: 2, ballots: { 1: true } },
    });
    expect(await screen.findByText('تصويت: إلغاء آخر حكم للذكاء الاصطناعي')).toBeTruthy();
    press('منح إدارة اللعب لإنسان');
    await screen.findAllByRole('button', { name: 'منح الإدارة' });
    expect(englishTexts()).toEqual([]);
  });

  test('a person who runs the table', async () => {
    open('dm', { state: 'human_control', actingDm: { memberId: '1', grantedBy: '1', grantedAt: AT, note: '1' } });
    expect((await screen.findAllByText(/يدير .*اللعب/)).length).toBeGreaterThan(0);
    press('إعادة الإدارة إلى الذكاء الاصطناعي');
    await screen.findAllByRole('button', { name: 'إعادة الإدارة' });
    expect(englishTexts()).toEqual([]);
  });

  test.each(['off', 'co_dm'])('an AI that does not run the game (%s)', async (mode) => {
    open('dm', {}, { 'GET /campaigns/1/ai-dm': () => ({ campaignId: 1, mode, enabled: mode !== 'off', tokenBudget: 0, tokensUsed: 0 }) });
    await waitFor(() => expect(document.body.textContent).toContain(mode === 'off' ? 'الذكاء الاصطناعي متوقف' : 'سيد اللعبة يدير اللعبة'));
    expect(englishTexts()).toEqual([]);
  });

  test.each([
    'The experimental AI DM is disabled on this server', 'The AI DM seat is not enabled', 'token budget exhausted', 'Server-wide AI token cap reached',
  ])('a table that the server keeps closed: %s', async (message) => {
    open('player', {}, { 'GET /campaigns/1/ai-dm': () => refuse(403, message) });
    await waitFor(() => expect(document.body.textContent).toMatch(/الذكاء الاصطناعي|الميزانية/));
    expect(englishTexts()).toEqual([]);
  });
});

test('the steps to set up the AI', async () => {
  const check = (key: string, detailKey: string, detailParams: object = {}, ok = true) => ({
    key, ok, status: ok ? 'ok' : 'blocked', actor: 'dm', title: key, detail: 'detail', detailKey, detailParams, ...(ok ? {} : { fixHref: '/' }),
  });
  serve({
    'GET /campaigns/1/ai-dm/readiness': () => AiDmReadiness.parse({
      campaignId: 1, ok: false, driverOk: false, mode: 'driver', budgetRemaining: 5, estimatedCost: { estimatedTotalTokens: 10, note: '' },
      provider: { configured: true, providerType: 'openai', model: 'm', source: 'campaign', credentialSource: 'stored', ready: true },
      checks: [
        check('serverFlag', 'serverFlag.offMember', {}, false), check('serverCap', 'serverCap.within', { total: 1, cap: 2 }),
        check('provider', 'provider.ready', { providerType: 'openai', model: 'gpt', source: 'server', credentialSource: 'environment' }),
        check('model', 'model.rejected', { reason: `Model 'x' ${aiStoryEn.aiStory.server.modelNotAllowed.slice("Model '{{model}}' ".length).replace('{{allowed}}', 'y')}` }, false),
        check('mode', 'mode.driver'), check('budget', 'budget.available', { used: 1, budget: 2, remaining: 1 }), check('writeMode', 'writeMode.direct'),
        check('rulesContent', 'rulesContent.present'), check('supportConsent', 'supportConsent.none'), check('secretPolicy', 'secretPolicy.body'),
        check('driverTools', 'driverTools.ok', { providerType: 'openai' }),
      ],
    }),
  });
  renderAs('dm', <AiSetupChecklist campaignId={1} isAdmin={false} />);
  await screen.findByRole('list');
  expect(englishTexts()).toEqual([]);
});

describe('what the server writes in English', () => {
  /** English in, the same English out; in Arabic no English word but names. */
  const both = async (text: string, translate: (text: string) => string) => {
    await i18n.changeLanguage('en');
    expect(translate(text)).toBe(text);
    await i18n.changeLanguage('ar');
    expect(translate(text).replace(/\u2068[^\u2069]*\u2069|\]\([^)]*\)/g, ''), text).not.toMatch(/[A-Za-z]{2,}/);
  };
  const sentence = (text: string) => serverStoryText(i18n.t, text);

  test('each fixed sentence is one that the server really writes', async () => {
    const server = ['ai-driver/ai-driver.service.ts', 'ai-driver/driver-safety.ts', 'ai-dm/providers/errors.ts']
      .map((file) => serverSource(file)).join('');
    for (const [key, text] of Object.entries(aiStoryEn.aiStory.server)) {
      if (text.includes('{{')) continue;
      await both(text, sentence);
      // The two sentences about a withheld reply are put together from two parts.
      const part = key.startsWith('withheldBy') ? text.slice(0, text.indexOf(', so it was')) : text;
      expect(server.includes(part), key).toBe(true);
    }
  });

  test.each([
    'AI provider returned HTTP 502 Bad Gateway',
    'AI provider returned HTTP 429 Too Many Requests — The provider account has no remaining credits or quota for this API key.',
    'AI provider reported an error in its reply',
    'AI provider reported an error in its reply: Service Unavailable',
    'AI provider reported an error in its reply — The provider is rate-limiting this API key; this is usually temporary.',
    'openai: request timed out after 60000ms', 'openai: stream idle for 60000ms', 'AI provider stream idle for 60000ms',
    'openai: request aborted', 'openai: stream aborted', 'openai: network error', 'openai: stream connection failed',
    'openai: connection closed before the response body was complete', 'openai: the server answered, but with no usable reply',
  ])('a problem of the provider: %s', (text) => both(text, sentence));

  test('an answer from the rules keeps the rule and puts the rest in Arabic', async () => {
    const answer = (text: string) => rulesAnswerText(i18n.t, text);
    await both('**1** *(spell)*\n\n8d6\n\n*Source: SRD · CC-BY-4.0*\n[Open in compendium](/c/1/compendium/5)\n\nOther matches: Fire Bolt, Fire Shield.', answer);
    await both('**1**\n\n*Source: Campaign homebrew*', answer);
    await both('**1**\n\n*Source: Campaign homebrew · Runa*', answer);
    await both('No entry in **SRD** or your campaign\'s homebrew matches “fire”.\n\nTry a broader term, the exact name (e.g. a spell or condition), or check the spelling.', answer);
    await both('This campaign has no rule system configured, so I can’t look up “fire” in a compendium.\n\nA DM can pick a rule system in **Campaign Settings → Rule system** to scope rules lookups to an installed pack (e.g. the D&D 5e SRD).', answer);
    expect(answer('A rule in its own words.')).toBe('A rule in its own words.');
  });
});

test('each thing that the AI may do has a name in both languages', async () => {
  const list = (text: string, start: string, end: string) => {
    const from = text.indexOf(start);
    expect(from, start).toBeGreaterThan(-1);
    return [...text.slice(from, text.indexOf(end, from)).matchAll(/'([a-z]+(?:_[a-z]+)+)'/g)].map(([, name]) => name!);
  };
  const names = [
    ...list(serverSource('ai-driver/driver-tool-policy.ts'), 'DRIVER_ALONE_TOOLS = {', '} as const'),
    ...list(serverSource('ai-driver/ai-driver.service.ts'), 'DRIVER_PLAYER_SAFE_READ_TOOLS: ', ']);'),
  ];
  expect(names.length).toBeGreaterThan(90);
  const say = (name: string, more: object = {}) =>
    toolActivityText(resolveToolActivity({ type: 'tool', campaignId: 1, name, isError: false, proposed: false, at: AT, ...more }, { campaignId: 1, encounterId: 1 }), i18n.t);
  for (const name of names) {
    await i18n.changeLanguage('ar');
    expect(say(name), name).not.toMatch(/[A-Za-z]/);
    // The English name is read off the id, as it always was.
    await i18n.changeLanguage('en');
    expect(say(name)).toBe(`The AI DM ${name.replaceAll('_', ' ')}`);
  }
  expect(say('next_turn', { isError: true, encounterId: 2 })).toBe('The AI DM next turn failed (other encounter)');
  await i18n.changeLanguage('ar');
  expect(say('next_turn', { isError: true, encounterId: 2 })).toBe('الذكاء الاصطناعي: الانتقال إلى الدور التالي — فشل (في مواجهة أخرى)');
});
