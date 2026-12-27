import { expect, test } from '@playwright/test';
import type { AiDmTranscriptEvent, CampaignEvent } from '@campfire/schema';
import {
  catchUpSeq,
  dmEntryText,
  emptyTranscript,
  messageArrived,
  transcriptReducer,
  type DmEntry,
  type PlayerEntry,
  type ToolEntry,
  type TranscriptState,
} from '../../src/features/ai-dm/transcript';
import {
  advanceNarrationLog,
  formatNarrationLogAddition,
  hearStory,
  silenceNarrationLogBaseline,
} from '../../src/features/ai-dm/narrationAccessibility';

/** Issue #2309: the story says what really happened, live and after a reload. */

const at = '2026-12-24T10:00:00.000Z';

function row(seq: number, kind: AiDmTranscriptEvent['kind'], turnId: string, payload: Record<string, unknown>): AiDmTranscriptEvent {
  return { eventId: `e${seq}`, seq, campaignId: 1, kind, actorUserId: null, actorName: null, clientRef: null, turnId, payload, at };
}
const start = { type: 'authoritative' } as const;
const live = (event: Record<string, unknown>) =>
  ({ type: 'stream', event: { campaignId: 1, at, ...event } as unknown as CampaignEvent }) as const;
const stored = (event: AiDmTranscriptEvent) => live({ type: 'transcript', event });
const run = (state: TranscriptState, ...actions: Parameters<typeof transcriptReducer>[1][]) => actions.reduce(transcriptReducer, state);
const reload = (...events: AiDmTranscriptEvent[]) => run(emptyTranscript, start, { type: 'serverEvents', events });
const replies = (s: TranscriptState) => s.entries.filter((e): e is DmEntry => e.kind === 'dm');
const tools = (s: TranscriptState) => s.entries.filter((e): e is ToolEntry => e.kind === 'tool');
/** What a person sees, in order. */
const shown = (s: TranscriptState) => s.entries.map((e) =>
  e.kind === 'dm' ? `${e.status}: ${dmEntryText(e)}` : e.kind === 'tool' ? `${e.name} ${e.outcome}` : e.kind);

const usage = { steps: 1, tokensUsed: 5, budgetRemaining: 100 };
/** The frames of a turn that breaks off, in the order the server sends them. */
function brokenTurn(text: string, seq: number, turnId: string) {
  const stuck = row(seq, 'control', turnId, { action: 'stuck', reason: 'provider_error' });
  const ended = row(seq + 1, 'turn.ended', turnId, { stopReason: 'provider_error', narration: text, errorMessage: 'down', ...usage });
  return {
    rows: [stuck, ended],
    frames: [
      live({ type: 'turn.start' }),
      live({ type: 'narration.delta', text }),
      stored(stuck),
      live({ type: 'stuck', reason: 'provider_error', detail: 'down' }),
      live({ type: 'turn.error', stopReason: 'provider_error', code: 'transport', message: 'down', retryable: true, ...usage }),
      live({ type: 'turn.end', stopReason: 'provider_error', ...usage }),
      stored(ended),
    ],
  };
}

test('a reply that breaks off is one bubble, and later replies leave no copies behind', () => {
  const broken = brokenTurn('The gate cre', 1, 't1');
  const narration = row(3, 'narration', 't2', { text: 'The gate opens.' });
  const ended = row(4, 'turn.ended', 't2', { stopReason: 'complete', ...usage });
  const s = run(
    emptyTranscript, start, ...broken.frames,
    live({ type: 'turn.start' }),
    live({ type: 'narration.delta', text: 'The gate ' }),
    live({ type: 'narration.delta', text: 'opens.' }),
    live({ type: 'narration.message', text: 'The gate opens.' }),
    stored(narration),
    live({ type: 'turn.end', stopReason: 'complete', ...usage }),
    stored(ended),
  );
  expect(replies(s).map(dmEntryText)).toEqual(['The gate cre', 'The gate opens.']);
  expect(replies(s).every((e) => e.status === 'done')).toBe(true);
  expect(shown(reload(...broken.rows, narration, ended))).toEqual(shown(s));
});

test('text broken off in a later step stays behind the whole steps, however often it is delivered', () => {
  const first = row(1, 'narration', 't1', { text: 'You enter.' });
  const roll = row(2, 'tool', 't1', { name: 'roll_dice', isError: false, proposed: false });
  const ended = row(3, 'turn.ended', 't1', { stopReason: 'provider_error', narration: 'Then a sh', ...usage });
  const s = run(
    emptyTranscript, start,
    live({ type: 'turn.start' }),
    live({ type: 'narration.delta', text: 'You enter.' }),
    stored(first), stored(roll),
    live({ type: 'narration.delta', text: 'Then a sh' }),
    stored(ended),
  );
  expect(replies(s)).toHaveLength(1);
  expect(dmEntryText(replies(s)[0])).toBe('You enter.\n\nThen a sh');
  const again = run(s, { type: 'serverEvents', events: [first, roll, ended] });
  expect(shown(again)).toEqual(shown(s));
  expect(shown(reload(first, roll, ended))).toEqual(shown(s));
  // Even when the end arrives first.
  const endFirst = run(reload(ended), { type: 'serverEvents', events: [first, roll] });
  expect(replies(endFirst).map(dmEntryText)).toEqual(['You enter.\n\nThen a sh']);
});

test('a reply the server never put on record goes when the next one starts', () => {
  const s = run(
    emptyTranscript, start,
    live({ type: 'turn.start' }),
    live({ type: 'narration.delta', text: 'Lost in a restart' }),
    live({ type: 'turn.start' }),
    live({ type: 'narration.delta', text: 'New' }),
  );
  expect(shown(s)).toEqual(['streaming: New']);
});

test('a withheld reply is not brought back', () => {
  const s = run(
    emptyTranscript, start,
    live({ type: 'turn.start' }),
    live({ type: 'narration.delta', text: 'Refused words' }),
    stored(row(1, 'turn.ended', 't1', { stopReason: 'content_withheld', ...usage })),
  );
  expect(shown(s)).toEqual(['done: ']);
  // The same when the provider reports the refusal as a failure: the server then sends an empty text.
  const { frames } = brokenTurn('Refused words', 1, 't1');
  const failed = run(emptyTranscript, start, ...frames.slice(0, -1),
    stored(row(2, 'turn.ended', 't1', { stopReason: 'provider_error', narration: '', ...usage })));
  expect(replies(failed).map(dmEntryText)).toEqual(['']);
});

const change = (outcome?: string) =>
  row(5, 'tool', 't1', { name: 'update_character_hp', isError: false, proposed: false, pendingConfirmation: true, ...(outcome ? { outcome } : {}) });

for (const outcome of ['applied', 'rejected', 'failed', 'unknown'] as const) {
  test(`a waiting change becomes "${outcome}" on its own line, live and after a reload`, () => {
    const waiting = run(emptyTranscript, start, stored(change('waiting')), stored(row(6, 'control', 't1', { action: 'paused' })));
    expect(tools(waiting).map((e) => e.outcome)).toEqual(['waiting']);
    const settled = run(waiting, stored(change(outcome)));
    expect(settled.entries).toHaveLength(waiting.entries.length);
    expect(tools(settled).map((e) => e.outcome)).toEqual([outcome]);
    expect(settled.lastSeq).toBe(6);
    expect(tools(reload(change(outcome)))).toEqual(tools(settled));
  });
}

test('a change that ran at once has no mark, and one from an older server does not claim a result', () => {
  expect(tools(reload(row(1, 'tool', 't1', { name: 'next_turn', isError: false, proposed: false })))[0].outcome).toBeUndefined();
  expect(tools(reload(change()))[0].outcome).toBe('unknown');
});

test('a page read before the decision, or while the change was being made, does not undo the result', () => {
  for (const [result, read] of [['rejected', 'waiting'], ['applied', 'unknown'], ['failed', 'unknown']] as const) {
    const settled = reload(change(result));
    const late = [change(read)];
    expect(tools(run(settled, { type: 'serverEvents', events: late }))[0].outcome).toBe(result);
    expect(tools(run(settled, { type: 'reconcileInitialAuthoritative', events: late, keepEntryIds: new Set() }))[0].outcome).toBe(result);
  }
});

test('catching up goes back to the oldest change still shown as waiting', () => {
  const later = row(9, 'narration', 't2', { text: 'Later.' });
  expect(catchUpSeq(emptyTranscript)).toBe(0);
  expect(catchUpSeq(reload(change('waiting'), later))).toBe(4);
  expect(catchUpSeq(reload(change('applied'), later))).toBe(9);
});

test('a screen reader hears the decision once, in the same words as on screen', () => {
  const waiting = reload(change('waiting'));
  const cursor = silenceNarrationLogBaseline(waiting.entries);
  const settled = run(waiting, stored(change('rejected')));
  const heard = advanceNarrationLog(settled.entries, cursor);
  expect(heard.additions).toHaveLength(1);
  expect(formatNarrationLogAddition(heard.additions[0], { formatOutcome: (o) => `<${o}>` })).toContain('· <rejected>');
  // A line that came in while the page was still loading is read out too.
  expect(hearStory(waiting.entries, null, { newIds: new Set(['e5']), oldIds: new Set() }).additions).toHaveLength(1);
  expect(advanceNarrationLog(run(settled, stored(change('rejected'))).entries, heard.cursor).additions).toHaveLength(0);
});

const message = (unread?: string) => ({
  ...row(5, 'player.action', 't1', { text: 'I search.', ...(unread ? { unread } : {}) }), actorName: 'Runa', clientRef: 'ref',
});
const messages = (s: TranscriptState) => s.entries.filter((e): e is PlayerEntry => e.kind === 'player');

test('a message says whether the AI has read it, live and after a reload', () => {
  const waiting = reload(message('waiting'), row(9, 'narration', 't2', { text: 'Later.' }));
  expect(messages(waiting).map((e) => e.unread)).toEqual(['waiting']);
  // After a lost connection it is read again, because its line changes in place.
  expect(catchUpSeq(waiting)).toBe(4);
  for (const now of [undefined, 'dropped'] as const) {
    const settled = run(waiting, stored(message(now)));
    expect(messages(settled).map((e) => e.unread)).toEqual([now]);
    expect(catchUpSeq(settled)).toBe(9);
    // A page that was read earlier may arrive later.
    expect(messages(run(settled, { type: 'serverEvents', events: [message('waiting')] })).map((e) => e.unread)).toEqual([now]);
  }
});

test('the typed text is kept when the AI did not read the message', () => {
  const cutOff = new Error('cut off');
  expect(messageArrived(reload(message('waiting')), 'ref', cutOff)).toBe(true);
  expect(messageArrived(reload(message()), 'ref', cutOff)).toBe(true);
  expect(messageArrived(reload(message('dropped')), 'ref', cutOff)).toBe(false);
});

test('a screen reader hears once that the AI did not read a message', () => {
  const waiting = reload(message('waiting'));
  const cursor = silenceNarrationLogBaseline(waiting.entries);
  const heard = advanceNarrationLog(run(waiting, stored(message('dropped'))).entries, cursor);
  expect(heard.additions.map((a) => formatNarrationLogAddition(a, { formatDropped: () => '<dropped>' }))).toEqual(['Runa: I search. · <dropped>']);
  expect(advanceNarrationLog(run(waiting, stored(message())).entries, cursor).additions).toHaveLength(0);
});

test('a dispute or a hint says so in the same way, and is read out in the same way', () => {
  const dispute = (unread?: string) => ({
    ...row(5, 'control', 't1', { control: 'dispute', objection: 'I dodged.', ...(unread ? { unread } : {}) }), actorName: 'Runa',
  });
  const marks = (s: TranscriptState) => s.entries.map((e) => (e.kind === 'system' ? e.unread : 'other'));
  const waiting = reload(dispute('waiting'));
  expect(marks(waiting)).toEqual(['waiting']);
  expect(catchUpSeq(waiting)).toBe(4);
  const dropped = run(waiting, stored(dispute('dropped')));
  expect(marks(run(dropped, { type: 'serverEvents', events: [dispute('waiting')] }))).toEqual(['dropped']);
  expect(marks(run(waiting, stored(dispute())))).toEqual([undefined]);

  const cursor = silenceNarrationLogBaseline(waiting.entries);
  const words = { formatSystem: (a: { text?: string }) => `Runa: ${a.text}`, formatDropped: () => '<dropped>' };
  expect(advanceNarrationLog(dropped.entries, cursor).additions.map((a) => formatNarrationLogAddition(a, words))).toEqual(['Runa: I dodged. · <dropped>']);
});
