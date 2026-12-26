import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { GroundingPanel, type GroundingClaimRecord } from '../../src/features/ai-dm/GroundingPanel';
import { AT, renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('a source without a number is named without one', async () => {
  const claim: GroundingClaimRecord = {
    id: 1,
    campaignId: 1,
    turn: 1,
    claimIndex: 0,
    kind: 'canon',
    claimText: 'Mira is the duke.',
    status: 'unsupported',
    reason: 'unsupported_citation',
    citations: [
      { type: 'npc', id: 0, status: 'unsupported', reason: 'not_retrieved' },
      { type: 'rule', id: 7, status: 'unsupported', reason: 'not_retrieved' },
    ],
    provider: 'p',
    model: 'm',
    createdAt: AT,
    correction: null,
    correctedBy: null,
    correctedAt: null,
  };
  serve({ 'GET /campaigns/1/ai-dm/grounding': () => [claim] });
  renderAs('player', <GroundingPanel campaignId={1} isDm={false} />);
  await screen.findByText(/Mira is the duke/);
  const [npc, rule] = screen.getAllByRole('listitem').slice(-2).map((li) => li.textContent);
  expect(npc).toMatch(/^npc — \S/);
  expect(rule).toMatch(/^rule #7 — \S/);
});
