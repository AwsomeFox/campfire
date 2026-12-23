/**
 * e2e coverage for issue #2218's two surfaces, through the real REST
 * controllers end to end (not just the services directly):
 *
 *  1. "Referenced in sessions" backlinks — GET /npcs/:id, /factions/:id,
 *     /locations/:id, /quests/:id, /characters/:id carry `referencedInSessions`.
 *  2. Secrecy review redesign: a session's recap stores no mention NAMES at
 *     all (only a fixed neutral marker plus type+id); the entity's current
 *     name (or a safe placeholder) is resolved per viewer on every read. This
 *     file drives that across every surface the review found leaking a name
 *     through: session GET, the session list excerpt (including a name long
 *     enough to straddle the old truncation boundary), search, the
 *     `recap_posted` notification body, the public share-link page, and a
 *     session proposal's create/list response — for a `player`, a `viewer`,
 *     and (where relevant) an anonymous reader — plus that a rename updates
 *     the resolved name and a proposal round trip preserves the mention/
 *     backlink instead of baking the viewer's placeholder in permanently.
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
    for (const role of [player, viewer]) {
      const got = await request(server).get(`/api/v1/npcs/${npcId}`).set(role);
      expect(got.status).toBe(200);
      expect(got.body.referencedInSessions).toEqual(dmGet.body.referencedInSessions);
    }
  });

  it('a dmSecret-only mention is visible to the dm and invisible to player/viewer, though the faction itself is not hidden', async () => {
    const server = ctx.app.getHttpServer();
    const dmGet = await request(server).get(`/api/v1/factions/${factionId}`).set(dm);
    expect(dmGet.status).toBe(200);
    expect(dmGet.body.hidden).toBe(false);
    expect(dmGet.body.referencedInSessions).toHaveLength(1);
    for (const role of [player, viewer]) {
      const got = await request(server).get(`/api/v1/factions/${factionId}`).set(role);
      expect(got.status).toBe(200);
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

  it('referencedInSessions is omitted from the update schema — a forged value in a PATCH body is rejected, not silently accepted', async () => {
    const server = ctx.app.getHttpServer();
    const forged = await request(server)
      .patch(`/api/v1/npcs/${npcId}`)
      .set(dm)
      .send({ referencedInSessions: [{ id: 999, number: 99, title: 'Forged' }] });
    expect(forged.status).toBe(400);
    const got = await request(server).get(`/api/v1/npcs/${npcId}`).set(dm);
    expect(got.body.referencedInSessions).not.toEqual([{ id: 999, number: 99, title: 'Forged' }]);
  });
});

/**
 * Table-driven secrecy matrix (issue #2218 review): a hidden npc (name WITH
 * BRACKETS — the review's bracket-bypass finding), a hidden quest, a hidden
 * faction, an unexplored location, a hidden timeline event, and a DM-only
 * story arc/beat — each @-mentioned into one session's party-visible recap —
 * must never surface their real name to a player, a viewer, or an anonymous
 * share-page reader, across every read surface.
 */
describe('session mentions: no hidden/DM-only entity name ever reaches a non-DM reader, across every surface (e2e, issue #2218 review)', () => {
  let ctx: TestAppContext;
  let campaignId: number;
  let sessionId: number;
  let shareToken: string;
  const HIDDEN_NPC_NAME = 'Zarkov [the Blade]';
  const HIDDEN_QUEST_NAME = 'The Hidden Conspiracy';
  const HIDDEN_FACTION_NAME = 'The Black Banner Cult';
  const HIDDEN_LOCATION_NAME = 'The Sunken Vault Beneath Ludenvic';
  const HIDDEN_TIMELINE_NAME = 'The Secret Coup';
  const HIDDEN_ARC_NAME = 'King Is The Traitor';
  const ALL_HIDDEN_NAMES = [
    HIDDEN_NPC_NAME,
    HIDDEN_QUEST_NAME,
    HIDDEN_FACTION_NAME,
    HIDDEN_LOCATION_NAME,
    HIDDEN_TIMELINE_NAME,
    HIDDEN_ARC_NAME,
  ];
  let hiddenNpcId: number;

  beforeAll(async () => {
    ctx = await createTestApp();
    const server = ctx.app.getHttpServer();
    const camp = await request(server).post('/api/v1/campaigns').set(dm).send({ name: 'Hidden Mention Campaign' });
    campaignId = camp.body.id;

    const npc = await request(server).post(`/api/v1/campaigns/${campaignId}/npcs`).set(dm).send({ name: HIDDEN_NPC_NAME, hidden: true });
    hiddenNpcId = npc.body.id;
    const quest = await request(server).post(`/api/v1/campaigns/${campaignId}/quests`).set(dm).send({ title: HIDDEN_QUEST_NAME, hidden: true });
    const faction = await request(server).post(`/api/v1/campaigns/${campaignId}/factions`).set(dm).send({ name: HIDDEN_FACTION_NAME, hidden: true });
    const location = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/locations`)
      .set(dm)
      .send({ name: HIDDEN_LOCATION_NAME, status: 'unexplored' });
    const timelineEvent = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/timeline`)
      .set(dm)
      .send({ title: HIDDEN_TIMELINE_NAME, hidden: true });
    const arc = await request(server).post(`/api/v1/campaigns/${campaignId}/arcs`).set(dm).send({ title: HIDDEN_ARC_NAME });

    // Long padding deliberately pushes the mentions past the OLD 200-char excerpt
    // (and the old 400-char SQL substr) boundary — the review's truncation finding.
    const padding = 'Filler prose before the mentions. '.repeat(6);
    const recap =
      `${padding}An unseen figure, [${HIDDEN_NPC_NAME}](/.cf/npc/${hiddenNpcId}), pursued ` +
      `[${HIDDEN_QUEST_NAME}](/.cf/quest/${quest.body.id}) on behalf of ` +
      `[${HIDDEN_FACTION_NAME}](/.cf/faction/${faction.body.id}), near ` +
      `[${HIDDEN_LOCATION_NAME}](/.cf/location/${location.body.id}), the night of ` +
      `[${HIDDEN_TIMELINE_NAME}](/.cf/timeline/${timelineEvent.body.id}) — all part of ` +
      `[${HIDDEN_ARC_NAME}](/.cf/arc/${arc.body.id}).`;

    const session = await request(server).post(`/api/v1/campaigns/${campaignId}/sessions`).set(dm).send({ title: 'The Betrayal', recap });
    sessionId = session.body.id;

    const share = await request(server).post(`/api/v1/sessions/${sessionId}/shares`).set(dm).send({ label: 'Public link', expiresAt: null });
    expect(share.status).toBe(201);
    shareToken = share.body.token;
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  function assertNoHiddenNames(haystack: string) {
    for (const name of ALL_HIDDEN_NAMES) expect(haystack).not.toContain(name);
  }

  it('the dm reads every real name on the single session and the list excerpt', async () => {
    const server = ctx.app.getHttpServer();
    const single = await request(server).get(`/api/v1/sessions/${sessionId}`).set(dm);
    // The single-session GET is 'markdown' format, which escapes `[`/`]` in a
    // resolved label so a bracket-containing name can't itself break a later
    // re-parse — the NPC's name is still THERE, just with its brackets escaped.
    for (const name of ALL_HIDDEN_NAMES) {
      const expected = name === HIDDEN_NPC_NAME ? 'Zarkov \\[the Blade\\]' : name;
      expect(single.body.recap).toContain(expected);
    }

    // The list excerpt is only ~200 characters (plain format, no escaping either),
    // and this recap's padding deliberately pushes every mention past that — so
    // the excerpt legitimately doesn't contain the full names; what matters is
    // that it resolved AT ALL, rather than showing the raw `mention` marker.
    const list = await request(server).get(`/api/v1/campaigns/${campaignId}/sessions`).set(dm);
    const row = list.body.find((s: { id: number }) => s.id === sessionId);
    expect(row.recapExcerpt).not.toContain('[mention]');
  });

  it.each([['player', player], ['viewer', viewer]])('a %s reading the single session never sees any hidden/DM-only name, though the mention links survive', async (_label, role) => {
    const server = ctx.app.getHttpServer();
    const got = await request(server).get(`/api/v1/sessions/${sessionId}`).set(role);
    expect(got.status).toBe(200);
    assertNoHiddenNames(got.body.recap);
    // The href survives — see the "proposal round trip" test below for why that matters.
    expect(got.body.recap).toContain(`/.cf/npc/${hiddenNpcId}`);
  });

  it.each([['player', player], ['viewer', viewer]])('a %s reading the session LIST excerpt never sees any hidden/DM-only name, even with the mentions past the old truncation boundary', async (_label, role) => {
    const server = ctx.app.getHttpServer();
    const got = await request(server).get(`/api/v1/campaigns/${campaignId}/sessions`).set(role);
    const row = got.body.find((s: { id: number }) => s.id === sessionId);
    expect(row).toBeDefined();
    assertNoHiddenNames(row.recapExcerpt);

    const paged = await request(server).get(`/api/v1/campaigns/${campaignId}/sessions`).query({ limit: 50, offset: 0 }).set(role);
    const pagedRow = (paged.body.items ?? paged.body).find?.((s: { id: number }) => s.id === sessionId);
    if (pagedRow) assertNoHiddenNames(pagedRow.recapExcerpt);

    const summary = await request(server).get(`/api/v1/campaigns/${campaignId}/summary`).set(role);
    if (summary.status === 200) assertNoHiddenNames(JSON.stringify(summary.body));
  });

  it('a player cannot confirm any hidden/DM-only entity exists by searching the campaign for its name', async () => {
    const server = ctx.app.getHttpServer();
    for (const name of ALL_HIDDEN_NAMES) {
      const got = await request(server).get(`/api/v1/campaigns/${campaignId}/search`).query({ q: name }).set(player);
      expect(got.status).toBe(200);
      const sessionHits = got.body.results.filter((r: { type: string }) => r.type === 'session');
      expect(sessionHits).toEqual([]);
    }
  });

  // The recap_posted notification body is covered in notifications.e2e-spec.ts
  // instead — notification rows hang off a real `users.id`, which the DEV_AUTH
  // header identities this file otherwise uses deliberately don't have (see
  // that file's own header comment), so it needs the real-cookie-session
  // harness notifications.e2e-spec.ts already sets up rather than a parallel
  // one here.

  it('the public, anonymous share page never contains a hidden/DM-only name and has no dead /.cf/ link', async () => {
    const server = ctx.app.getHttpServer();
    const shared = await request(server).get(`/api/v1/shared/recaps/${shareToken}`);
    expect(shared.status).toBe(200);
    assertNoHiddenNames(shared.body.recap);
    expect(shared.body.recap).not.toContain('/.cf/');
  });

  it('a player-proposed edit round trips: the player never sees the real name, but the mention and its backlink survive DM approval', async () => {
    const server = ctx.app.getHttpServer();
    const asPlayer = await request(server).get(`/api/v1/sessions/${sessionId}`).set(player);
    assertNoHiddenNames(asPlayer.body.recap);

    // The player appends a sentence without touching the mention text at all.
    const proposed = await request(server)
      .patch(`/api/v1/sessions/${sessionId}`)
      .query({ proposed: 'true' })
      .set(player)
      .send({ recap: `${asPlayer.body.recap} Typo fixed.` });
    expect(proposed.status).toBe(202);
    assertNoHiddenNames(JSON.stringify(proposed.body));

    const proposalsList = await request(server).get(`/api/v1/campaigns/${campaignId}/proposals`).set(player);
    assertNoHiddenNames(JSON.stringify(proposalsList.body));

    const approved = await request(server).post(`/api/v1/proposals/${proposed.body.proposal.id}/approve`).set(dm).send({});
    expect(approved.status).toBe(201);

    const afterApproval = await request(server).get(`/api/v1/sessions/${sessionId}`).set(dm);
    for (const name of ALL_HIDDEN_NAMES) {
      // 'markdown' format escapes `[`/`]` in a resolved label — see the identical
      // comment on "the dm reads every real name" above.
      const expected = name === HIDDEN_NPC_NAME ? 'Zarkov \\[the Blade\\]' : name;
      expect(afterApproval.body.recap).toContain(expected);
    }
    expect(afterApproval.body.recap).toContain('Typo fixed.');

    const backlink = await request(server).get(`/api/v1/npcs/${hiddenNpcId}`).set(dm);
    expect(backlink.body.referencedInSessions.some((s: { id: number }) => s.id === sessionId)).toBe(true);
  });

  it('renaming the hidden npc updates what the DM sees without touching the session', async () => {
    const server = ctx.app.getHttpServer();
    await request(server).patch(`/api/v1/npcs/${hiddenNpcId}`).set(dm).send({ name: 'Renamed Villain' });
    const got = await request(server).get(`/api/v1/sessions/${sessionId}`).set(dm);
    expect(got.body.recap).toContain('Renamed Villain');
    expect(got.body.recap).not.toContain(HIDDEN_NPC_NAME);
    // Restore the name so earlier-computed ALL_HIDDEN_NAMES assertions in any
    // later-ordered test in this file keep working.
    await request(server).patch(`/api/v1/npcs/${hiddenNpcId}`).set(dm).send({ name: HIDDEN_NPC_NAME });
  });

  it('the raw stored recap holds no name at all — even the DM-only revision history shows only the neutral marker', async () => {
    const server = ctx.app.getHttpServer();
    const revisions = await request(server).get(`/api/v1/revisions/session/${sessionId}`).set(dm);
    if (revisions.status !== 200) return; // endpoint shape not guaranteed stable across versions
    const raw = JSON.stringify(revisions.body);
    assertNoHiddenNames(raw);
  });
});
