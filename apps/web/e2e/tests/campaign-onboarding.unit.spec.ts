import { expect, test } from '@playwright/test';
import type { CharacterStatus } from '@campfire/schema';
import { deriveCampaignOnboarding } from '../../src/features/dashboard/campaignOnboarding';
import {
  campaignOnboardingStorageKey,
  persistCampaignOnboardingPrefs,
  readCampaignOnboardingPrefs,
} from '../../src/features/dashboard/campaignOnboardingState';

type SummaryInput = Parameters<typeof deriveCampaignOnboarding>[0];

function summary(overrides: object = {}): SummaryInput {
  return { party: [], encounters: [], sessions: [], ...overrides } as SummaryInput;
}

function character(id: number, name: string, status: CharacterStatus) {
  return { id, name, status };
}

test.describe('campaign setup steps (#507, #2301)', () => {
  test('an empty campaign starts at invite, with three steps', () => {
    const plan = deriveCampaignOnboarding(summary(), { campaignId: 42, memberCount: 1 });

    expect(plan.steps.map((step) => [step.id, step.done, step.href])).toEqual([
      ['invite', false, '/c/42/members#invite'],
      ['party', false, '/c/42/party?action=new'],
      ['play', false, '/c/42/encounters?action=new'],
    ]);
    expect(plan.nextStep?.id).toBe('invite');
    expect(plan.doneCount).toBe(0);
    expect(plan.totalCount).toBe(3);
    expect(plan.complete).toBe(false);
  });

  test('solo mode skips invitations and resumes at party setup', () => {
    const plan = deriveCampaignOnboarding(summary(), { campaignId: 42, memberCount: 1, soloMode: true });

    expect(plan.steps.map((step) => step.id)).toEqual(['party', 'play']);
    expect(plan.nextStep?.id).toBe('party');
    expect(plan.totalCount).toBe(2);
  });

  test('the AI offer appears only while the AI is off and never replaces the next step', () => {
    for (const [aiSeat, offered] of [
      [{ enabled: false, mode: 'off' }, true],
      [{ enabled: true, mode: 'off' }, true],
      // A new campaign that inherited its mode from the server's defaults.
      [{ enabled: false, mode: 'driver' }, true],
      [{ enabled: true, mode: 'co_dm' }, false],
      [{ enabled: true, mode: 'driver' }, false],
      [undefined, false],
    ] as const) {
      const plan = deriveCampaignOnboarding(summary(), { campaignId: 42, memberCount: 2, aiSeat });
      const label = JSON.stringify(aiSeat);
      expect(plan.offerAiSetup, label).toBe(offered);
      expect(plan.nextStep?.id, label).toBe('party');
      expect(plan.totalCount, label).toBe(3);
    }
  });

  test('is complete with a member, a character and a fight', () => {
    const plan = deriveCampaignOnboarding(
      summary({ party: [character(1, 'Aria', 'active')], encounters: [{ status: 'ended' }] }),
      { campaignId: 42, memberCount: 3 },
    );

    expect(plan.complete).toBe(true);
    expect(plan.nextStep).toBeNull();
    expect(plan.doneCount).toBe(plan.totalCount);
    expect(plan.offerSampleFight).toBe(false);
  });

  test('a session counts as playing, because a game can have no fight', () => {
    const plan = deriveCampaignOnboarding(summary({ sessions: [{ number: 1 }] }), { campaignId: 42, memberCount: 2 });
    expect(plan.steps.find((step) => step.id === 'play')?.done).toBe(true);
    expect(plan.offerSampleFight).toBe(true);
  });

  test('an unfinished character counts as added and the step leads to its sheet', () => {
    const plan = deriveCampaignOnboarding(
      summary({ party: [character(6, 'Aria', 'active'), character(7, 'Wren', 'draft')] }),
      { campaignId: 42, memberCount: 2 },
    );
    const party = plan.steps.find((step) => step.id === 'party')!;

    expect(party.done).toBe(true);
    expect(party.href).toBe('/c/42/characters/7');
    expect(party.bodyKey).toBe('campaignOnboarding.steps.party.draftBody');
    expect(party.bodyParams).toEqual({ name: 'Wren' });
    expect(plan.nextStep?.id).toBe('play');
  });

  test('a party of only dead or retired characters does not count', () => {
    const party = [character(1, 'Aria', 'dead'), character(2, 'Bryn', 'retired')];
    const plan = deriveCampaignOnboarding(summary({ party }), { campaignId: 42, memberCount: 2 });
    expect(plan.nextStep?.id).toBe('party');
    expect(plan.steps.find((step) => step.id === 'party')?.href).toBe('/c/42/party?action=new');
  });

  test('playing leads to the table when the AI runs the game, and to a new fight otherwise', () => {
    const hrefFor = (enabled: boolean, mode: 'off' | 'co_dm' | 'driver') =>
      deriveCampaignOnboarding(summary(), { campaignId: 42, memberCount: 2, aiSeat: { enabled, mode } })
        .steps.find((step) => step.id === 'play')?.href;
    expect(hrefFor(true, 'driver')).toBe('/c/42/table');
    expect(hrefFor(false, 'driver')).toBe('/c/42/encounters?action=new');
    expect(hrefFor(true, 'co_dm')).toBe('/c/42/encounters?action=new');
    expect(hrefFor(false, 'off')).toBe('/c/42/encounters?action=new');
  });
});

test.describe('campaign onboarding localStorage state (#507)', () => {
  test('round-trips per-campaign preferences and tolerates bad storage', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };

    expect(readCampaignOnboardingPrefs(storage, 7)).toEqual({ skipped: false, soloMode: false });
    expect(persistCampaignOnboardingPrefs(storage, 7, { skipped: true, soloMode: true })).toBe(true);
    expect(values.has(campaignOnboardingStorageKey(7))).toBe(true);
    expect(readCampaignOnboardingPrefs(storage, 7)).toEqual({ skipped: true, soloMode: true });

    values.set(campaignOnboardingStorageKey(8), '{not json');
    expect(readCampaignOnboardingPrefs(storage, 8).skipped).toBe(false);
    expect(persistCampaignOnboardingPrefs(null, 8, { skipped: true, soloMode: true })).toBe(false);
  });

  test('a value saved by the six-step guide keeps its answers', () => {
    const saved = JSON.stringify({ skipped: true, checklistOpen: true, soloMode: true });
    const storage = { getItem: () => saved, setItem: () => {} };
    expect(campaignOnboardingStorageKey(9)).toBe('cf.campaignOnboarding.9');
    expect(readCampaignOnboardingPrefs(storage, 9)).toEqual({ skipped: true, soloMode: true });
  });
});
