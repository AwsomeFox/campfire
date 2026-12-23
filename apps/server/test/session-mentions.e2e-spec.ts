/**
 * e2e coverage for issue #2218's two surfaces, end-to-end through the real REST
 * controllers (not just the services directly):
 *
 *  1. "Referenced in sessions" backlinks — GET /npcs/:id, /factions/:id,
 *     /locations/:id, /quests/:id, /characters/:id now carry
 *     `referencedInSessions`, computed from the SAME identity-persisted
 *     `/.cf/<type>/<id>` mention token the web picker inserts (issue #739).
 *  2. Secrecy review follow-up: a mention of a HIDDEN npc/quest/faction or an
 *     UNEXPLORED location, authored into a session's party-visible `recap`,
 *     must never reach a non-DM reader — not as a resolvable link (already
 *     true) and not even as the plain-text label (the actual gap this review
 *     caught: the authored label is very likely the entity's real name,
 *     since the web mention picker inserts `target.name`). Covered for both
 *     `player` and `viewer`, on both the session-list excerpt and the
 *     single-session full recap.
 */
import request from 'supertest';
import { createTestApp, closeTestApp, type TestAppContext } from './test-app';

const dm = { 'x-dev-role': 'dm', 'x-dev-user': 'dm-1' };
const player = { 'x-dev-role': 'player', 'x-dev-user': 'p-1' };
const viewer = { 'x-dev-role': 'viewer', 'x-dev-user': 'v-1' };

describe('session mentions / "Referenced in sessions" backlinks (e2e)', () => {
  let ctx: TestAppContext;
  let campaignId: number;
  let npcId: number;
  let factionId: number;

  beforeAll(async () => {
    ctx = await createTestApp();
    const server = ctx.app.getHttpServer();
    const camp = await request(server).post('/api/v1/campaigns').set(dm).send({ name: 'Mentions Campaign' });
    campaignId = camp.body.id;

    const npc = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/npcs`)
      .set(dm)
      .send({ name: 'Captain Varos', hidden: false });
    npcId = npc.body.id;

    const faction = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/factions`)
      .set(dm)
      .send({ name: 'The Black Banner', hidden: false });
    factionId = faction.body.id;

    // One session mentions the NPC in the party-visible recap, and the faction
    // ONLY in the DM-only dmSecret.
    await request(server)
      .post(`/api/v1/campaigns/${campaignId}/sessions`)
      .set(dm)
      .send({
        title: 'The Gate',
        recap: `We met [Captain Varos](/.cf/npc/${npcId}) at the gate.`,
        dmSecret: `Secretly orchestrated by [The Black Banner](/.cf/faction/${factionId}).`,
      });
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  it('a party-visible mention is returned to every role', async () => {
    const server = ctx.app.getHttpServer();

    const dmGet = await request(server).get(`/api/v1/npcs/${npcId}`).set(dm);
    expect(dmGet.status).toBe(200);
    expect(dmGet.body.referencedInSessions).toEqual([expect.objectContaining({ title: 'The Gate' })]);

    const playerGet = await request(server).get(`/api/v1/npcs/${npcId}`).set(player);
    expect(playerGet.status).toBe(200);
    expect(playerGet.body.referencedInSessions).toEqual(dmGet.body.referencedInSessions);

    const viewerGet = await request(server).get(`/api/v1/npcs/${npcId}`).set(viewer);
    expect(viewerGet.status).toBe(200);
    expect(viewerGet.body.referencedInSessions).toEqual(dmGet.body.referencedInSessions);
  });

  it('a dmSecret-only mention is visible to the dm and invisible to player/viewer, though the faction itself is not hidden', async () => {
    const server = ctx.app.getHttpServer();

    const dmGet = await request(server).get(`/api/v1/factions/${factionId}`).set(dm);
    expect(dmGet.status).toBe(200);
    expect(dmGet.body.hidden).toBe(false);
    expect(dmGet.body.referencedInSessions).toHaveLength(1);
    expect(dmGet.body.referencedInSessions[0].title).toBe('The Gate');

    for (const role of [player, viewer]) {
      const got = await request(server).get(`/api/v1/factions/${factionId}`).set(role);
      expect(got.status).toBe(200);
      // The faction row itself is fully visible (not hidden) — only the
      // backlink, sourced from dmSecret text, is withheld.
      expect(got.body.name).toBe('The Black Banner');
      expect(got.body.referencedInSessions).toEqual([]);
    }
  });

  it('an entity nobody mentioned gets an empty list, not a missing field', async () => {
    const server = ctx.app.getHttpServer();
    const unmentioned = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/npcs`)
      .set(dm)
      .send({ name: 'Nobody Talks About Me', hidden: false });

    const got = await request(server).get(`/api/v1/npcs/${unmentioned.body.id}`).set(dm);
    expect(got.body.referencedInSessions).toEqual([]);
  });
});

describe('session mentions: a hidden entity @-mentioned in a session recap never leaks its name (e2e, issue #2218 review)', () => {
  let ctx: TestAppContext;
  let campaignId: number;
  let hiddenNpcId: number;
  let sessionId: number;
  const HIDDEN_NPC_NAME = 'Vex the Assassin';

  beforeAll(async () => {
    ctx = await createTestApp();
    const server = ctx.app.getHttpServer();
    const camp = await request(server).post('/api/v1/campaigns').set(dm).send({ name: 'Hidden Mention Campaign' });
    campaignId = camp.body.id;

    // DM-only: hidden defaults to DM-only on create (issue #754), but be explicit.
    const npc = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/npcs`)
      .set(dm)
      .send({ name: HIDDEN_NPC_NAME, hidden: true });
    hiddenNpcId = npc.body.id;

    // The DM's own mention picker would offer this hidden NPC (the picker's role
    // is the AUTHOR's), so a DM can and does @-mention it by NAME into the
    // party-visible recap, exactly like any other mention.
    const session = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/sessions`)
      .set(dm)
      .send({
        title: 'The Betrayal',
        recap: `An unseen figure, [${HIDDEN_NPC_NAME}](/.cf/npc/${hiddenNpcId}), struck from the shadows.`,
      });
    sessionId = session.body.id;
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  it('the dm reads the real recap verbatim, for both the single session and the list excerpt', async () => {
    const server = ctx.app.getHttpServer();

    const single = await request(server).get(`/api/v1/sessions/${sessionId}`).set(dm);
    expect(single.body.recap).toContain(HIDDEN_NPC_NAME);
    expect(single.body.recap).toContain(`/.cf/npc/${hiddenNpcId}`);

    const list = await request(server).get(`/api/v1/campaigns/${campaignId}/sessions`).set(dm);
    const row = list.body.find((s: { id: number }) => s.id === sessionId);
    expect(row.recapExcerpt).toContain(HIDDEN_NPC_NAME);
  });

  it.each([['player', player], ['viewer', viewer]])(
    'a %s reading the single session never sees the hidden NPC name or its id',
    async (_label, role) => {
      const server = ctx.app.getHttpServer();
      const got = await request(server).get(`/api/v1/sessions/${sessionId}`).set(role);
      expect(got.status).toBe(200);
      expect(got.body.recap).not.toContain(HIDDEN_NPC_NAME);
      expect(got.body.recap).not.toContain(`/.cf/npc/${hiddenNpcId}`);
      expect(got.body.recap).not.toContain('/.cf/');
    },
  );

  it.each([['player', player], ['viewer', viewer]])(
    'a %s reading the session LIST (recapExcerpt) never sees the hidden NPC name or its id',
    async (_label, role) => {
      const server = ctx.app.getHttpServer();
      const got = await request(server).get(`/api/v1/campaigns/${campaignId}/sessions`).set(role);
      const row = got.body.find((s: { id: number }) => s.id === sessionId);
      expect(row).toBeDefined();
      expect(row.recapExcerpt).not.toContain(HIDDEN_NPC_NAME);
      expect(row.recapExcerpt).not.toContain(`/.cf/npc/${hiddenNpcId}`);
    },
  );

  it('a player cannot confirm the hidden NPC exists by searching the campaign for its name', async () => {
    const server = ctx.app.getHttpServer();
    const got = await request(server)
      .get(`/api/v1/campaigns/${campaignId}/search`)
      .query({ q: HIDDEN_NPC_NAME })
      .set(player);
    expect(got.status).toBe(200);
    // Neither as a direct npc hit (already excluded — npc is hidden) NOR as an
    // incidental session-recap text match (the actual #2218 review gap).
    const sessionHits = got.body.results.filter((r: { type: string }) => r.type === 'session');
    expect(sessionHits).toEqual([]);
  });
});
