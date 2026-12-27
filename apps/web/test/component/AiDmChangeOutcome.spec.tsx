/** Issue #2309: a line says in words whether a change waits, was made, was rejected or failed. */
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import i18n from '../../src/i18n';
import { AiDmToolActivityRow } from '../../src/features/ai-dm/AiDmActivityChip';
import { TranscriptRow } from '../../src/features/ai-dm/AiDmTranscriptUi';
import { resolveToolActivity } from '../../src/features/ai-dm/toolActivity';
import type { ToolEntry } from '../../src/features/ai-dm/transcript';

const at = '2026-12-24T10:00:00.000Z';

const line = (outcome?: ToolEntry['outcome']) => {
  const entry: ToolEntry = { id: 'e1', kind: 'tool', name: 'next_turn', isError: false, proposed: false, encounterId: 7, at, ...(outcome ? { outcome } : {}) };
  render(<MemoryRouter><TranscriptRow entry={entry} campaignId={1} encounterId={7} /></MemoryRouter>);
};
const banner = (pendingConfirmation: boolean) => {
  const chip = resolveToolActivity(
    { type: 'tool', campaignId: 1, name: 'next_turn', isError: false, proposed: false, pendingConfirmation, encounterId: 7, at },
    { campaignId: 1, encounterId: 7 },
  );
  render(<MemoryRouter><AiDmToolActivityRow chip={chip} at={Date.now()} /></MemoryRouter>);
};

describe('changes that wait for a DM (#2309)', () => {
  beforeAll(() => i18n.changeLanguage('en'));
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage('en');
  });

  test.each([
    ['waiting', 'Next turn · waits for a DM'],
    ['applied', 'Next turn · approved and made'],
    ['rejected', 'Next turn · rejected'],
    ['failed', 'Next turn · failed'],
    ['unknown', 'Next turn · result unknown'],
  ] as const)('the line of a change that is %s', (outcome, words) => {
    line(outcome);
    expect(screen.getByText(words)).toBeTruthy();
  });

  test('a change that ran at once has no mark', () => {
    line();
    expect(screen.getByText('Next turn')).toBeTruthy();
  });

  test('the mark is translated', async () => {
    await i18n.changeLanguage('ar');
    line('waiting');
    expect(screen.getByText('الانتقال إلى الدور التالي · بانتظار موافقة سيد اللعبة')).toBeTruthy();
  });

  test('the banner on the fight page does not claim a change that only waits', () => {
    banner(true);
    expect(screen.getByText('The AI DM asked for approval: Next turn')).toBeTruthy();
    expect(screen.queryByText('The AI DM next turn')).toBeNull();
  });

  test('the banner for a change that ran is as before', () => {
    banner(false);
    expect(screen.getByText('The AI DM next turn')).toBeTruthy();
  });
});
