/** Issue #2497: a line in the story says when the AI has not read a player's message. */
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, expect, test } from 'vitest';
import i18n from '../../src/i18n';
import { TranscriptRow } from '../../src/features/ai-dm/AiDmTranscriptUi';
import type { PlayerEntry } from '../../src/features/ai-dm/transcript';

const line = (unread?: PlayerEntry['unread']) => render(
  <MemoryRouter>
    <TranscriptRow entry={{ id: 'e1', kind: 'player', memberName: 'Runa', text: 'I search.', at: '2026-12-26T10:00:00.000Z', unread }} campaignId={1} />
  </MemoryRouter>,
);

beforeAll(() => i18n.changeLanguage('en'));
afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('en');
});

test.each([
  ['en', 'waiting', 'Waiting for the AI'],
  ['en', 'dropped', 'The AI did not read this message. Send it again to get an answer.'],
  ['ar', 'dropped', 'لم يقرأ الذكاء الاصطناعي هذه الرسالة. أرسلها مرة أخرى للحصول على رد.'],
] as const)('in %s, a message that is %s', async (language, unread, words) => {
  await i18n.changeLanguage(language);
  line(unread);
  expect(screen.getByText(words)).toBeTruthy();
});

test('a message that the AI read has no mark', () => {
  const { container } = line();
  expect(container.textContent).toBe('RunaI search.');
});
