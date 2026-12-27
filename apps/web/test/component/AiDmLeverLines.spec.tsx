/** Retry, hints, disputes and stops: the story says in plain words what happened. */
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, expect, test } from 'vitest';
import type { AiDmTranscriptEvent } from '@campfire/schema';
import i18n from '../../src/i18n';
import { TranscriptRow } from '../../src/features/ai-dm/AiDmTranscriptUi';
import { emptyTranscript, transcriptReducer, type SystemEntry } from '../../src/features/ai-dm/transcript';

/** What a person reads for one line that the server kept. */
async function read(language: string, payload: Record<string, unknown>, kind: AiDmTranscriptEvent['kind'] = 'control', actorName: string | null = 'Runa') {
  await i18n.changeLanguage(language);
  const event = { eventId: 'e1', seq: 1, campaignId: 1, kind, actorUserId: null, actorName, clientRef: null, turnId: null, payload, at: '2026-12-26T10:00:00.000Z' };
  const [entry] = transcriptReducer(emptyTranscript, { type: 'serverEvents', events: [event] }).entries;
  return render(<MemoryRouter><TranscriptRow entry={entry as SystemEntry} campaignId={1} /></MemoryRouter>).container.textContent;
}

beforeAll(() => i18n.changeLanguage('en'));
afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('en');
});

test.each([
  [{ control: 'retry' }, 'Runa asked the AI to try again.'],
  [{ control: 'retry', text: 'Look up.' }, 'Runa asked the AI to try again, with a hint: “Look up.”'],
  // Kept by an older server, before the dialog said that everybody reads it.
  [{ control: 'retry', hint: 'The baron did it.' }, 'Runa asked the AI to try again.'],
  [{ control: 'dispute', objection: 'I dodged.' }, 'Runa disagrees with the AI: “I dodged.”'],
  [{ control: 'dispute', objection: 'I dodged.', unread: 'waiting' }, 'Runa disagrees with the AI: “I dodged.”Waiting for the AI'],
  [{ control: 'retry', text: 'Look up.', dmOnly: true }, 'Runa asked the AI to try again, with a hint: “Look up.” · Only DMs can read this.'],
  [{ control: 'dispute', objection: 'I dodged.', dmOnly: true }, 'Runa disagrees with the AI: “I dodged.” · Only DMs can read this.'],
  [
    { control: 'dispute', objection: 'I dodged.', unread: 'dropped' },
    'Runa disagrees with the AI: “I dodged.”The AI did not read this message. Send it again to get an answer.',
  ],
  [{ control: 'emergency-pause', state: 'paused', reason: 'policy violations reached 5' }, 'The AI DM was paused.'],
  [{ control: 'safety_hold', state: 'paused' }, 'The table was paused.'],
  [{ control: 'safety_hold_released', state: 'paused' }, 'The table is no longer paused.'],
  [{ control: 'vote_expired_on_restart', kind: 'pause' }, 'A table vote ran out while the server was off.'],
  [{ control: 'waits_for_players', state: 'running' }, 'The AI is waiting for the players. Write to it, and the fight goes on.'],
  [{ control: 'takeover', action: 'requested', memberId: '7' }, 'Runa asked for a human to take the DM seat.'],
  [{ control: 'takeover', action: 'granted', memberId: '7' }, 'A human took over the DM seat.'],
  [{ control: 'takeover', action: 'handback', memberId: '7' }, 'The DM seat went back to the AI.'],
  [{ control: 'from_a_newer_server', state: 'odd' }, 'Something changed at the table.'],
])('%j', async (payload, words) => {
  expect(await read('en', payload)).toBe(words);
  cleanup();
  const arabic = await read('ar', payload, 'control', null);
  expect(arabic).toMatch(/[\u0600-\u06ff]/);
  expect(arabic?.replace(/Look up|I dodged/, '')).not.toMatch(/[A-Za-z]/);
});

test('a turn that was stopped, without what the AI had written', async () => {
  const stopped = { stopReason: 'frozen', narration: 'The door' };
  expect(await read('en', stopped, 'turn.cancelled', null)).toBe('The AI was stopped before it had finished.');
  cleanup();
  expect(await read('ar', stopped, 'turn.cancelled', null)).toBe('أُوقف الذكاء الاصطناعي قبل أن ينتهي.');
});
