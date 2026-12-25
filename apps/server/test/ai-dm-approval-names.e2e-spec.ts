import request from 'supertest';
import type { AiDmToolConfirmation } from '@campfire/schema';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';

/** #2371 — a change that waits for a DM says whom it is about. Characters and combatants are numbered separately. */
describe('ai-dm driver — who a waiting change is about (#2371)', () => {
  let h: AiEvalHarness;
  let campaignId: number;

  beforeEach(async () => {
    h = await createAiEvalHarness({ model: 'names-model' });
    await h.enableExperimental();
    campaignId = await h.createCampaign('Names');
    await h.configureSeat(campaignId, { mode: 'driver', tokenBudget: 10_000_000 });
    expect((await api('post', `campaigns/${campaignId}/ai-dm/collaborative`, { enabled: true })).status).toBe(200);
  });
  afterEach(() => h.close());

  type Call = [tool: string, args: Record<string, unknown>];
  const api = (method: 'get' | 'post' | 'patch' | 'delete', url: string, body?: object) => {
    const req = request(h.server)[method](`/api/v1/${url}`).set(dm);
    return body ? req.send(body) : req;
  };
  const made = async (url: string, body: object) => {
    const res = await api('post', url, body);
    if (res.status >= 300) throw new Error(`${url}: ${res.status} ${res.text}`);
    return res.body;
  };
  const character = async (name: string): Promise<number> =>
    (await made(`campaigns/${campaignId}/characters`, { name, hpCurrent: 20, hpMax: 20 })).id;
  /** A prepared fight, and the numbers of its monsters. The party is in it as well. */
  const fight = async (...names: string[]) => {
    const { id: encounterId } = await made(`campaigns/${campaignId}/encounters`, { name: 'Ambush' });
    for (const [i, name] of names.entries()) {
      await made(`encounters/${encounterId}/combatants`, { kind: 'monster', name, hpMax: 7 + i, statblock: { ac: 10, dex: 10 } });
    }
    const { combatants } = (await api('get', `encounters/${encounterId}`)).body as { combatants: Array<{ id: number; kind: string }> };
    return { encounterId, ids: combatants.filter((c) => c.kind === 'monster').map((c) => c.id).sort((a, b) => a - b) };
  };
  const ai = async (...calls: Call[]) => {
    h.resetMock();
    h.script(
      ...calls.map(([name, args]) => ({ text: '', toolCalls: [{ id: 'call_0', name, arguments: args }] })),
      { text: `The air crackles (${Math.random()}).` },
    );
    expect((await h.sendMessage(campaignId, { input: 'Go on.' }, player)).status).toBe(201);
  };
  const waiting = async (): Promise<AiDmToolConfirmation[]> => (await api('get', `campaigns/${campaignId}/ai-dm/tool-confirmations`)).body;
  const names = async () => (await waiting()).map((entry) => entry.names);

  it('a character and a combatant with the same number keep their own names', async () => {
    const { encounterId, ids } = await fight('Goblin', 'Ogre');
    const heroes: number[] = [];
    while (!heroes.includes(ids[1])) heroes.push(await character(`Hero ${heroes.length}`));
    const shared = ids[1];

    await ai(['update_character_hp', { characterId: shared, delta: -7 }], ['remove_combatant', { encounterId, combatantId: shared }]);
    expect(await names()).toEqual([
      { characterId: { name: `Hero ${heroes.indexOf(shared)}` } },
      { combatantId: { name: 'Ogre' } },
    ]);
  });

  it('names nobody it does not find: another fight, another campaign, no such number', async () => {
    const here = await fight('Goblin');
    const there = await fight('Ogre');
    const mine = campaignId;
    campaignId = await h.createCampaign('Elsewhere');
    const stranger = await character('Stranger');
    const elsewhere = await fight('Wraith');
    campaignId = mine;
    await ai(
      ['remove_combatant', { encounterId: here.encounterId, combatantId: there.ids[0] }],
      // Each fight has its own, whichever one the DM is looking at.
      ['remove_combatant', { encounterId: there.encounterId, combatantId: there.ids[0] }],
      ['remove_combatant', { encounterId: elsewhere.encounterId, combatantId: elsewhere.ids[0] }],
      ['level_up_character', { characterId: stranger }],
      ['level_up_character', { characterId: 999_999 }],
    );
    expect(await names()).toEqual([{}, { combatantId: { name: 'Ogre' } }, {}, {}, {}]);
  });

  it('two with the same name are told apart, the actor and the targets of an action too', async () => {
    const { encounterId, ids: [first, second, ogre, bat] } = await fight('Goblin', 'Goblin', 'Ogre', 'Bat');
    await made(`encounters/${encounterId}/roll-initiative`, {});
    await made(`encounters/${encounterId}/start`, {});
    const hit = { damage: [{ formula: '1d4', type: 'fire' }] };
    const spec = { mode: 'attack', attack: { bonus: '+0' }, targets: { count: 2, allow: 'any' }, outcomes: { hit, crit: hit } };
    const act = (actorCombatantId: number, targetIds: number[]): Call =>
      ['resolve_action', { encounterId, actorCombatantId, actionName: 'Spark', spec, targetIds, commit: true }];
    await ai(act(first, [second, ogre]), act(ogre, [bat]));
    const [byGoblin, byOgre] = await waiting();
    expect(byGoblin.names).toEqual({ actorCombatantId: { name: 'Goblin', hp: { current: 7, max: 7 } } });
    expect(byGoblin.summary).toMatch(new RegExp(`^Goblin · Spark — Goblin: .*; Goblin is #${second}, HP 8 of 8$`));
    expect(byOgre.names).toEqual({ actorCombatantId: { name: 'Ogre' } });
    expect(byOgre.summary).not.toMatch(/ is #/);
    // Hit points are for the DM; the AI is told what it was told before.
    expect(JSON.stringify(h.mock.received)).not.toContain('is #');
  });

  it('follows a new name, and keeps the last one of somebody who is gone', async () => {
    const mira = await character('Mira');
    const { encounterId, ids: [goblin] } = await fight('Goblin');
    await ai(['update_character_hp', { characterId: mira, delta: -1 }], ['remove_combatant', { encounterId, combatantId: goblin }]);
    expect((await api('patch', `characters/${mira}`, { name: 'Mirabel' })).status).toBe(200);
    expect((await api('delete', `encounters/${encounterId}/combatants/${goblin}`)).status).toBeLessThan(300);
    expect(await names()).toEqual([{ characterId: { name: 'Mirabel' } }, { combatantId: { name: 'Goblin' } }]);
  });

  it('the first AI turn is turn 1', async () => {
    const mira = await character('Mira');
    await ai(['update_character_hp', { characterId: mira, delta: -1 }]);
    await ai(['update_character_hp', { characterId: mira, delta: -2 }]);
    expect((await waiting()).map((entry) => entry.turnNumber)).toEqual([1, 2]);
  });
});
