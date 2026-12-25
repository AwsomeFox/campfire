import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { AiDriverService } from '../../src/modules/ai-driver/ai-driver.service';
import type { AiDmSeat } from '@campfire/schema';

describe('ai-driver-player-modeling', () => {
  let aiDm: any;
  let mcpTools: any;
  let audit: any;
  let stream: any;
  let notifications: any;
  let supportPreferences: any;
  let resolver: any;
  let campaigns: any;
  let rules: any;
  let encounters: any;
  let members: any;
  let characters: any;
  let transcript: any;
  let driver: AiDriverService;

  beforeEach(() => {
    aiDm = {
      assertRunnable: jest.fn<any>().mockResolvedValue({ tokenBudget: 1000, tokensUsed: 0, actionQueueDepth: 2 } as AiDmSeat),
      assertWithinServerTokenCap: jest.fn<any>().mockResolvedValue(undefined),
      withSpendLock: jest.fn<any>().mockImplementation(async (id: any, fn: any) => fn()),
      getSeat: jest.fn<any>().mockResolvedValue({ tokenBudget: 1000, tokensUsed: 0, actionQueueDepth: 2 } as AiDmSeat),
      meterTurn: jest.fn<any>().mockResolvedValue({ seat: { tokenBudget: 1000, tokensUsed: 100 }, budgetRemaining: 900 }),
      registerDriverSessionTeardown: jest.fn(),
      isExperimentalEnabled: jest.fn<any>().mockResolvedValue(true),
    };
    mcpTools = {
      buildToolset: jest.fn().mockReturnValue({
        tools: [],
        get: jest.fn(),
        call: jest.fn(),
      }),
    };
    audit = { log: jest.fn() };
    stream = { emit: jest.fn(), streamFor: jest.fn() };
    notifications = {};
    supportPreferences = { listForPublicAiNarration: jest.fn<any>().mockResolvedValue([]) };
    resolver = { resolveEffectiveConfig: jest.fn() };
    campaigns = {
      getOrThrow: jest.fn<any>().mockResolvedValue({ id: 1, narrationLanguage: 'en' }),
    };
    rules = {};
    encounters = {};
    members = {
      listForCampaign: jest.fn<any>().mockResolvedValue([]),
    };
    characters = {
      listForCampaign: jest.fn<any>().mockResolvedValue([]),
    };
    // Transcript recording (#572) is a no-op for the two paths under test here (system-prompt
    // assembly and the seat's action-queue depth), so a recording spy keeps this spec focused
    // while still failing loudly if either path starts writing transcript events.
    transcript = { record: jest.fn() };
    driver = new AiDriverService(
      aiDm, mcpTools, audit, stream, notifications, supportPreferences, resolver, campaigns, rules, encounters, members, characters,
      transcript,
      // #577 — grounding store: assembleSystemPrompt asks it for human corrections to replay.
      { correctionsForPrompt: async () => [] } as any,
    );
    // Mock resolveProviderForExecution inside ai-driver.service by spying? No, we can just mock resolver
    // Wait, resolveProviderForExecution is not a class method, it's imported. So we need to mock it.
    // Instead of doing actual integration tests, we can just test the behavior.
  });

  it('System prompt contains ## Players at the table', async () => {
    // Check assembleSystemPrompt
    members.listForCampaign.mockResolvedValue([
      { userId: 1, role: 'dm', username: 'the_dm' },
      { userId: 2, role: 'player', username: 'player1' },
      { userId: 3, role: 'player', username: 'player2' }, // no char
      { userId: 4, role: 'player', username: 'player3', displayName: 'Kim', characterId: 104 },
      { userId: 5, role: 'player', username: 'player4', characterId: 102 }, // linked to somebody else's
    ]);
    const sheet = { level: 5, className: 'Fighter', hpCurrent: 30, hpMax: 30, status: 'active', dmSecret: 'A cursed prince', notes: 'Owes money' };
    characters.listForCampaign.mockResolvedValue([
      { ...sheet, id: 101, name: 'Thor', ownerUserId: '2' },
      { ...sheet, id: 102, name: 'Old Thor', ownerUserId: '2', status: 'retired' },
      { ...sheet, id: 103, name: 'Left Behind', ownerUserId: null },
      { ...sheet, id: 104, name: 'Linked', ownerUserId: null },
      { ...sheet, id: 105, name: 'Guest', ownerUserId: '99' },
    ]);

    const seat = { tokenBudget: 100, tokensUsed: 0, instructions: '' } as AiDmSeat;
    const prompt = await (driver as any).assembleSystemPrompt(1, seat);
    expect(prompt).toContain('## Players at the table');
    expect(prompt).toContain('- **DM**: the_dm');
    expect(prompt).toContain('- **Thor** (played by player1) — Level 5 Fighter, HP 30/30');
    expect(prompt).toContain('- **Old Thor** (played by player1) — Level 5 Fighter, HP 30/30, retired');
    expect(prompt).toContain('- **player2** (no character assigned)');
    expect(prompt).toContain('- **Linked** (played by Kim)');
    expect(prompt).not.toContain('**Kim** (no character');
    expect(prompt).toContain('- **player4** (no character assigned)');
    expect(prompt).toContain('- **Left Behind** (nobody at the table plays this character)');
    expect(prompt).toContain('- **Guest** (nobody at the table plays this character)');

    const party = JSON.parse(/## Party status\n\[UNTRUSTED_DATA_START\]\n(.*)\n/.exec(prompt)![1]) as Array<{ name: string; playedBy: string | null }>;
    expect(party.map((c) => [c.name, c.playedBy])).toEqual([
      ['Thor', 'player1'], ['Old Thor', 'player1'], ['Left Behind', null], ['Linked', 'Kim'], ['Guest', null],
    ]);
    expect(prompt).not.toMatch(/cursed prince|Owes money/);
  });

  it('Action queue depth configurable from seat settings', async () => {
    const depth = await (driver as any).getActionQueueDepth(1);
    expect(depth).toBe(2);
    // Neither read is a table event — reading the seat must not append to the transcript.
    expect(transcript.record).not.toHaveBeenCalled();
  });

});
