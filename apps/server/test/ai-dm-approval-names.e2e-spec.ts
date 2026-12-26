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
    await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false, tokenBudget: 10_000_000 });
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
  const fight = async (title: string, ...names: string[]) => {
    const { id: encounterId } = await made(`campaigns/${campaignId}/encounters`, { name: title });
    for (const [i, name] of names.entries()) {
      await made(`encounters/${encounterId}/combatants`, { kind: 'monster', name, hpMax: 7 + i, statblock: { ac: 10, dex: 10 } });
    }
    const { combatants } = (await api('get', `encounters/${encounterId}`)).body as { combatants: Array<{ id: number; kind: string }> };
    return { encounterId, ids: combatants.filter((c) => c.kind === 'monster').map((c) => c.id).sort((a, b) => a - b) };
  };
  const ai = async (...calls: Call[]) => {
    h.resetMock();
    h.script(
      { text: '', toolCalls: calls.map(([name, args], i) => ({ id: `call_${i}`, name, arguments: args })) },
      { text: `The air crackles (${Math.random()}).` },
    );
    expect((await h.sendMessage(campaignId, { input: 'Go on.' }, player)).status).toBe(201);
  };
  const waiting = async (): Promise<AiDmToolConfirmation[]> => (await api('get', `campaigns/${campaignId}/ai-dm/tool-confirmations`)).body;
  const names = async () => (await waiting()).map((entry) => entry.names);

  it('a character and a combatant with the same number keep their own names', async () => {
    const { encounterId, ids } = await fight('Road', 'Goblin', 'Ogre');
    const heroes: number[] = [];
    while (!heroes.includes(ids[1])) heroes.push(await character(`Hero ${heroes.length}`));
    const shared = ids[1];

    await ai(['update_character_hp', { characterId: shared, delta: -7 }], ['remove_combatant', { encounterId, combatantId: shared }]);
    expect(await names()).toEqual([
      { characterId: { name: `Hero ${heroes.indexOf(shared)}` } },
      { encounterId: { name: 'Road' }, combatantId: { name: 'Ogre' } },
    ]);
  });

  it('names nobody it does not find: another fight, another campaign, no such number', async () => {
    const here = await fight('Road', 'Goblin');
    const there = await fight('Cave', 'Ogre');
    const mine = campaignId;
    campaignId = await h.createCampaign('Elsewhere');
    const stranger = await character('Stranger');
    const elsewhere = await fight('Crypt', 'Wraith');
    campaignId = mine;
    await ai(
      ['remove_combatant', { encounterId: here.encounterId, combatantId: there.ids[0] }],
      // Each fight has its own, whichever one the DM is looking at.
      ['remove_combatant', { encounterId: there.encounterId, combatantId: there.ids[0] }],
      ['remove_combatant', { encounterId: elsewhere.encounterId, combatantId: elsewhere.ids[0] }],
      ['level_up_character', { characterId: stranger }],
      ['level_up_character', { characterId: 999_999 }],
    );
    expect(await names()).toEqual([
      { encounterId: { name: 'Road' } },
      { encounterId: { name: 'Cave' }, combatantId: { name: 'Ogre' } },
      {},
      {},
      {},
    ]);
  });

  it('says in which fight, also when two fights have the same name', async () => {
    const road = await fight('Ambush', 'Goblin');
    const cave = await fight('Ambush', 'Goblin');
    await ai(['remove_combatant', { encounterId: cave.encounterId, combatantId: cave.ids[0] }], ['begin_encounter', { encounterId: road.encounterId }]);
    expect(await names()).toEqual([
      { encounterId: { name: `Ambush (#${cave.encounterId})` }, combatantId: { name: 'Goblin' } },
      { encounterId: { name: `Ambush (#${road.encounterId})` } },
    ]);
    expect((await api('delete', `encounters/${road.encounterId}`)).status).toBeLessThan(300);
    expect((await names())[0]).toMatchObject({ encounterId: { name: 'Ambush' } });
  });

  const running = async (...monsters: string[]) => {
    const prepared = await fight('Road', ...monsters);
    await made(`encounters/${prepared.encounterId}/roll-initiative`, {});
    await made(`encounters/${prepared.encounterId}/start`, {});
    return prepared;
  };
  /** Always hits, and burns on. */
  const spark = (encounterId: number, actorCombatantId: number, targetIds: number[]): Call => {
    const hit = { damage: [{ formula: '1d4', type: 'fire' }], effects: [{ condition: 'burning', ongoingDamage: 3 }] };
    const spec = { mode: 'attack', attack: { bonus: '+50' }, targets: { count: 3, allow: 'any' }, outcomes: { hit, miss: hit, crit: hit } };
    return ['resolve_action', { encounterId, actorCombatantId, actionName: 'Spark', spec, targetIds, commit: true }];
  };
  /** The summary without the dice. */
  const results = async () => (await waiting()).map(({ summary }) => summary?.replace(/attack .*? damage, burning/g, '...'));

  it('two with the same name are told apart, each next to what happens to it', async () => {
    const { encounterId, ids: [first, second, ogre, third, bat] } = await running('Goblin', 'Goblin', 'Ogre', 'Goblin', 'Bat');
    await ai(spark(encounterId, first, [third, ogre, second]), spark(encounterId, ogre, [bat]));
    expect((await waiting()).map((entry) => entry.names?.actorCombatantId)).toEqual([{ name: 'Goblin', hp: { current: 7, max: 7 } }, { name: 'Ogre' }]);
    const [a, b, c] = [`Goblin (#${first}, HP 7 of 7)`, `Goblin (#${second}, HP 8 of 8)`, `Goblin (#${third}, HP 10 of 10)`];
    expect(await results()).toEqual([
      `${a} · Spark — ${c}: ... | Ogre: ... | ${b}: ...; ${c}: 3 ongoing damage; Ogre: 3 ongoing damage; ${b}: 3 ongoing damage`,
      'Ogre · Spark — Bat: ...; Bat: 3 ongoing damage',
    ]);
    // Hit points are for the DM; the AI is told what it was told before.
    expect(JSON.stringify(h.mock.received)).not.toContain(`(#${third}`);
  });

  it('the result of an action follows a new name, so it never points to another with the old one', async () => {
    const { encounterId, ids: [wolf, , ogre] } = await running('Wolf', 'Wolf', 'Ogre');
    await ai(spark(encounterId, ogre, [wolf]));
    const rename = async (id: number, name: string) => expect((await api('patch', `encounters/${encounterId}/combatants/${id}`, { name })).status).toBe(200);
    await rename(wolf, 'Wolf (hurt)');
    await rename(ogre, 'Troll');
    expect(await results()).toEqual(['Troll · Spark — Wolf (hurt): ...; Wolf (hurt): 3 ongoing damage']);
    // Once it is gone, only the other wolf has that name.
    await rename(wolf, 'Wolf');
    expect((await api('delete', `encounters/${encounterId}/combatants/${wolf}`)).status).toBeLessThan(300);
    const gone = `Wolf (#${wolf}, no longer in this fight)`;
    expect(await results()).toEqual([`Troll · Spark — ${gone}: ...; ${gone}: 3 ongoing damage`]);
  });

  it('follows a new name, and keeps the last one of somebody who is gone', async () => {
    const mira = await character('Mira');
    const { encounterId, ids: [goblin] } = await fight('Road', 'Goblin');
    await ai(['update_character_hp', { characterId: mira, delta: -1 }], ['remove_combatant', { encounterId, combatantId: goblin }]);
    expect((await api('patch', `characters/${mira}`, { name: 'Mirabel' })).status).toBe(200);
    expect((await api('delete', `encounters/${encounterId}/combatants/${goblin}`)).status).toBeLessThan(300);
    expect(await names()).toEqual([{ characterId: { name: 'Mirabel' } }, { encounterId: { name: 'Road' }, combatantId: { name: 'Goblin' } }]);
  });

  it('names everybody in a list, and what else only has an id: a condition, an item, a creature from the rules (#2380)', async () => {
    const [mira, thorne] = [await character('Mira'), await character('Thorne')];
    const { encounterId, ids: [goblin] } = await fight('Road', 'Goblin');
    const combatant = `encounters/${encounterId}/combatants/${goblin}`;
    expect((await api('patch', combatant, { addConditionInstance: { id: 'c1', name: 'Prone' } })).status).toBe(200);
    const potion = (await made(`campaigns/${campaignId}/inventory`, { name: 'Potion' })).id;
    const ring = (await made(`campaigns/${campaignId}/inventory`, { name: 'Ring', ownerType: 'character', characterId: mira })).id;
    const toad = async () =>
      (await made(`campaigns/${campaignId}/homebrew`, { slug: 'bog-toad', name: 'Bog Toad', type: 'monster', data: { hit_points: 5, armor_class: 11 } })).id;
    const own = await toad();
    const mine = campaignId;
    campaignId = await h.createCampaign('Elsewhere');
    const stranger = await character('Stranger');
    const foreign = await toad();
    const idol = (await made(`campaigns/${campaignId}/inventory`, { name: 'Idol' })).id;
    campaignId = mine;

    await ai(
      ['award_xp', { campaignId, amount: 50, characterIds: [thorne, stranger, mira] }],
      ['update_combatant', { encounterId, combatantId: goblin, removeConditionInstanceId: 'c1' }],
      ['update_combatant', { encounterId, combatantId: goblin, updateConditionInstance: { id: 'c1', durationRounds: 2 } }],
      ['update_inventory_item', { itemId: potion, qtyDelta: 1 }],
      ['update_inventory_item', { itemId: ring, notes: 'gold' }],
      ['update_inventory_item', { itemId: idol, qtyDelta: 1 }],
      ['add_combatant', { encounterId, kind: 'monster', ruleEntryId: own }],
      ['add_combatant', { encounterId, kind: 'monster', ruleEntryId: foreign }],
      ['update_combatant', { encounterId, combatantId: goblin, addConditionInstance: { id: 'c1', name: 'Stunned' } }],
      ['update_combatant', { encounterId, combatantId: goblin, addConditionInstance: { id: 'c2', name: 'Stunned' } }],
    );
    const here = { encounterId: { name: 'Road' }, combatantId: { name: 'Goblin' } };
    expect(await names()).toEqual([
      { 'characterIds.0': { name: 'Thorne' }, 'characterIds.2': { name: 'Mira' } },
      { ...here, removeConditionInstanceId: { name: 'Prone' } },
      { ...here, 'updateConditionInstance.id': { name: 'Prone' } },
      { itemId: { name: 'Potion' } },
      { itemId: { name: 'Ring (Mira)' } },
      {},
      { encounterId: { name: 'Road' }, ruleEntryId: { name: 'Bog Toad' } },
      { encounterId: { name: 'Road' } },
      // It would take the place of that one; the next has an id of its own.
      { ...here, 'addConditionInstance.id': { name: 'Prone' } },
      here,
    ]);
  });

  it("gives today's maximum when more hit points are asked for, which is where they stop (#2477)", async () => {
    const mira = await character('Mira');
    const { encounterId, ids: [goblin] } = await fight('Road', 'Goblin');
    const set = (hpSet: number, rest = {}): Call => ['update_combatant', { encounterId, combatantId: goblin, hpSet, ...rest }];
    await ai(
      ['update_character_hp', { characterId: mira, set: 20 }],
      ['update_character_hp', { characterId: mira, set: 999 }],
      set(7), set(8), set(9, { hpMax: 9 }), set(12, { hpMax: 10 }),
    );
    const who = async () => (await names()).map((entry) => entry?.characterId ?? entry?.combatantId);
    const goblins = [{ name: 'Goblin' }, { name: 'Goblin', hpMax: 7 }, { name: 'Goblin' }, { name: 'Goblin' }];
    expect(await who()).toEqual([{ name: 'Mira' }, { name: 'Mira', hpMax: 20 }, ...goblins]);

    expect((await api('patch', `characters/${mira}`, { hpMax: 25 })).status).toBe(200);
    expect((await who())[1]).toEqual({ name: 'Mira', hpMax: 25 });
    const last = (await waiting()).at(-1)!;
    expect((await api('post', `campaigns/${campaignId}/ai-dm/tool-confirmations`, { action: 'approve', confirmationIds: [last.id] })).status).toBeLessThan(300);
    const { combatants } = (await api('get', `encounters/${encounterId}`)).body as { combatants: Array<{ id: number; hpCurrent: number; hpMax: number }> };
    expect(combatants.find((c) => c.id === goblin)).toMatchObject({ hpCurrent: 10, hpMax: 10 });
  });

  it('a level-up that waits first raises the maximum, and the hit points then go up to the new one (#2477)', async () => {
    const mira = await character('Mira');
    await ai(['level_up_character', { characterId: mira, hpMax: 28 }], ['update_character_hp', { characterId: mira, set: 28 }]);
    expect(await names()).toEqual([{ characterId: { name: 'Mira' } }, { characterId: { name: 'Mira', hpMax: 20 } }]);
    const approve = async (id: string | number) =>
      expect((await api('post', `campaigns/${campaignId}/ai-dm/tool-confirmations`, { action: 'approve', confirmationIds: [id] })).status).toBeLessThan(300);
    const [levelUp, hitPoints] = await waiting();
    await approve(levelUp.id);
    expect(await names()).toEqual([{ characterId: { name: 'Mira' } }]);
    await approve(hitPoints.id);
    expect((await api('get', `characters/${mira}`)).body).toMatchObject({ hpCurrent: 28, hpMax: 28 });
  });

  it('the first AI turn is turn 1', async () => {
    const mira = await character('Mira');
    await ai(['update_character_hp', { characterId: mira, delta: -1 }]);
    const [first] = await waiting();
    await made(`campaigns/${campaignId}/ai-dm/tool-confirmation`, { action: 'reject', confirmationId: first.id });
    await ai(['update_character_hp', { characterId: mira, delta: -2 }]);
    expect([first, ...(await waiting())].map((entry) => entry.turnNumber)).toEqual([1, 2]);
  });
});
