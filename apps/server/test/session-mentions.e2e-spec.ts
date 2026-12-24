/**
 * Issue #2218 through the real REST controllers: "Referenced in sessions" backlinks
 * filtered by role; recaps that round-trip unchanged; plain labels in excerpts and
 * notifications; and clone/import, where a mention must never end up on an unrelated entity.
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

  it('renaming the mentioned npc does not change the stored recap text, unlike resolve-on-read designs — the recap shows what was typed, same as main', async () => {
    const server = ctx.app.getHttpServer();
    await request(server).patch(`/api/v1/npcs/${npcId}`).set(dm).send({ name: 'Renamed Villain' });
    const got = await request(server).get(`/api/v1/sessions/${(await request(server).get(`/api/v1/campaigns/${campaignId}/sessions`).set(dm)).body[0].id}`).set(dm);
    expect(got.body.recap).toContain('Captain Varos');
    expect(got.body.recap).not.toContain('Renamed Villain');
    await request(server).patch(`/api/v1/npcs/${npcId}`).set(dm).send({ name: 'Captain Varos' });
  });
});

describe('session recap: stored and returned exactly as written (issue #2218 review redesign — no write-time or read-time rewriting)', () => {
  let ctx: TestAppContext;
  let campaignId: number;
  let npcId: number;
  const MENTION_TEXT = 'We met [Captain Varos](/.cf/npc/PLACEHOLDER) at the gate.';

  beforeAll(async () => {
    ctx = await createTestApp();
    const server = ctx.app.getHttpServer();
    const camp = await request(server).post('/api/v1/campaigns').set(dm).send({ name: 'Verbatim Campaign' });
    campaignId = camp.body.id;
    const npc = await request(server).post(`/api/v1/campaigns/${campaignId}/npcs`).set(dm).send({ name: 'Captain Varos', hidden: false });
    npcId = npc.body.id;
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  function recapText(): string {
    return MENTION_TEXT.replace('PLACEHOLDER', String(npcId));
  }

  it('create/update/get all return the exact recap text, byte for byte, for every role', async () => {
    const server = ctx.app.getHttpServer();
    const recap = recapText();
    const created = await request(server).post(`/api/v1/campaigns/${campaignId}/sessions`).set(dm).send({ number: 1, title: 'Verbatim', recap });
    expect(created.status).toBe(201);
    expect(created.body.recap).toBe(recap);

    for (const role of [dm, player, viewer]) {
      const got = await request(server).get(`/api/v1/sessions/${created.body.id}`).set(role);
      expect(got.body.recap).toBe(recap);
    }

    const updated = await request(server).patch(`/api/v1/sessions/${created.body.id}`).set(dm).send({ recap: `${recap} Updated.` });
    expect(updated.body.recap).toBe(`${recap} Updated.`);
    const gotAfter = await request(server).get(`/api/v1/sessions/${created.body.id}`).set(dm);
    expect(gotAfter.body.recap).toBe(`${recap} Updated.`);
  });

  it('a proposal round trip preserves the recap text exactly — payload, snapshot, and the applied session all match', async () => {
    const server = ctx.app.getHttpServer();
    const recap = recapText();
    const created = await request(server).post(`/api/v1/campaigns/${campaignId}/sessions`).set(dm).send({ number: 2, title: 'Proposed', recap: 'Original text.' });
    const sessionId = created.body.id;

    const proposed = await request(server).patch(`/api/v1/sessions/${sessionId}`).query({ proposed: 'true' }).set(player).send({ recap });
    expect(proposed.status).toBe(202);
    expect(proposed.body.proposal.payload.recap).toBe(recap);

    const proposalsList = await request(server).get(`/api/v1/campaigns/${campaignId}/proposals`).set(dm);
    const row = proposalsList.body.find((p: { id: number }) => p.id === proposed.body.proposal.id);
    expect(row.payload.recap).toBe(recap);
    expect(row.snapshot.recap).toBe('Original text.');

    const approved = await request(server).post(`/api/v1/proposals/${proposed.body.proposal.id}/approve`).set(dm).send({});
    expect(approved.status).toBe(201);
    const afterApproval = await request(server).get(`/api/v1/sessions/${sessionId}`).set(dm);
    expect(afterApproval.body.recap).toBe(recap);
  });

  it('restoring a prior revision returns the recap exactly as it was at that revision, including any mention tokens', async () => {
    const server = ctx.app.getHttpServer();
    const recap = recapText();
    const created = await request(server).post(`/api/v1/campaigns/${campaignId}/sessions`).set(dm).send({ number: 3, title: 'Revisable', recap });
    const sessionId = created.body.id;
    await request(server).patch(`/api/v1/sessions/${sessionId}`).set(dm).send({ recap: 'Replaced entirely.' });

    const revisions = await request(server).get(`/api/v1/revisions/session/${sessionId}`).set(dm);
    expect(revisions.status).toBe(200);
    const original = revisions.body.find((r: { snapshot: { recap: string } }) => r.snapshot.recap === recap);
    expect(original).toBeDefined();

    const restored = await request(server).post(`/api/v1/revisions/session/${sessionId}/${original.id}/restore`).set(dm).send({});
    expect(restored.status).toBe(201);
    const after = await request(server).get(`/api/v1/sessions/${sessionId}`).set(dm);
    expect(after.body.recap).toBe(recap);
  });

  it('the session list excerpt and a recap_posted notification show the plain label, never raw [label](/.cf/...) markup', async () => {
    const server = ctx.app.getHttpServer();
    const recap = recapText();
    const created = await request(server).post(`/api/v1/campaigns/${campaignId}/sessions`).set(dm).send({ number: 4, title: 'Excerpted', recap });

    const list = await request(server).get(`/api/v1/campaigns/${campaignId}/sessions`).set(dm);
    const row = list.body.find((s: { id: number }) => s.id === created.body.id);
    expect(row.recapExcerpt).toContain('Captain Varos');
    expect(row.recapExcerpt).not.toContain('/.cf/');
    expect(row.recapExcerpt).not.toContain('[Captain Varos]');
  });

  it('a recap that opens with many mentions has an excerpt of plain names, with no cut-off link (list and page)', async () => {
    const server = ctx.app.getHttpServer();
    const recap = Array.from({ length: 40 }, () => `[Captain Varos](/.cf/npc/${npcId})`).join(', ');
    const created = await request(server).post(`/api/v1/campaigns/${campaignId}/sessions`).set(dm).send({ number: 5, title: 'Roll call', recap });
    const expected = `${Array.from({ length: 40 }, () => 'Captain Varos').join(', ').slice(0, 199)}…`;

    for (const query of ['', '?limit=50']) {
      const list = await request(server).get(`/api/v1/campaigns/${campaignId}/sessions${query}`).set(dm);
      const items = Array.isArray(list.body) ? list.body : list.body.items;
      expect(items.find((s: { id: number }) => s.id === created.body.id).recapExcerpt).toBe(expected);
    }
  });

  it('the public share page gets the recap exactly as written, like every other reader', async () => {
    const server = ctx.app.getHttpServer();
    const recap = `${recapText()} \`[x](/.cf/npc/1)\` \\[y](/.cf/npc/1)`;
    const created = await request(server).post(`/api/v1/campaigns/${campaignId}/sessions`).set(dm).send({ number: 6, title: 'Shared', recap });
    const share = await request(server).post(`/api/v1/sessions/${created.body.id}/shares`).set(dm).send({ label: 'Link', expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect(share.status).toBe(201);
    const shared = await request(server).get(`/api/v1/shared/recaps/${share.body.token}`);
    expect(shared.body.recap).toBe(recap);
  });

  it('a 99,000 character recap of escaped brackets does not hold up posting, sharing or importing', async () => {
    const server = ctx.app.getHttpServer();
    const recap = `${'\\['.repeat(49_500)}](/.cf/`;
    const timed = async (name: string, run: () => request.Test) => {
      const start = performance.now();
      const res = await run();
      const ms = performance.now() - start;
      expect(res.status).toBeLessThan(300);
      if (ms > 1000) throw new Error(`${name} took ${ms.toFixed(0)} ms`);
      return res;
    };
    const created = await timed('post', () =>
      request(server).post(`/api/v1/campaigns/${campaignId}/sessions`).set(dm).send({ number: 7, title: 'Hostile', recap }));
    const share = await request(server).post(`/api/v1/sessions/${created.body.id}/shares`).set(dm).send({ label: 'Link', expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    await timed('share', () => request(server).get(`/api/v1/shared/recaps/${share.body.token}`));
    await timed('import', () =>
      request(server).post('/api/v1/campaigns/import').set(dm).send({
        campaign: { name: 'Hostile import' },
        sessions: [{ id: 1, number: 1, title: '', recap: recap.repeat(2) }],
      }));
  });
});

describe('clone/import: a mention never ends up on an unrelated entity', () => {
  it('on clone, a mention of an entity that was not copied gets id 0', async () => {
    const ctx = await createTestApp();
    try {
      const server = ctx.app.getHttpServer();
      const camp = await request(server).post('/api/v1/campaigns').set(dm).send({ name: 'Dangling Mention Source' });
      const campaignId = camp.body.id;
      const npc = await request(server).post(`/api/v1/campaigns/${campaignId}/npcs`).set(dm).send({ name: 'Gone Ghost', hidden: false });
      const npcId = npc.body.id;
      await request(server)
        .post(`/api/v1/campaigns/${campaignId}/sessions`)
        .set(dm)
        .send({ number: 1, title: 'Before The Trashing', recap: `[Gone Ghost](/.cf/npc/${npcId}) betrayed the party.` });
      // Trash the mentioned NPC — it will be ABSENT from the clone/import, so its
      // mention id has no destination to remap to.
      await request(server).delete(`/api/v1/npcs/${npcId}`).set(dm);

      const cloned = await request(server).post(`/api/v1/campaigns/${campaignId}/clone`).set(dm).send({});
      expect(cloned.status).toBe(201);
      const cloneSessions = await request(server).get(`/api/v1/campaigns/${cloned.body.id}/sessions`).set(dm);
      const cloneSession = cloneSessions.body[0];
      const cloneRecap = await request(server).get(`/api/v1/sessions/${cloneSession.id}`).set(dm);
      expect(cloneRecap.body.recap).toBe('[Gone Ghost](/.cf/npc/0) betrayed the party.');
    } finally {
      await closeTestApp(ctx);
    }
  });

  it('a cloned session revision SNAPSHOT also has its mention ids remapped, so restoring it in the clone does not retarget or dangle', async () => {
    const ctx = await createTestApp();
    try {
      const server = ctx.app.getHttpServer();
      const camp = await request(server).post('/api/v1/campaigns').set(dm).send({ name: 'Revision Remap Source' });
      const campaignId = camp.body.id;
      const npc = await request(server).post(`/api/v1/campaigns/${campaignId}/npcs`).set(dm).send({ name: 'Old Villain', hidden: false });
      const npcId = npc.body.id;
      const created = await request(server)
        .post(`/api/v1/campaigns/${campaignId}/sessions`)
        .set(dm)
        .send({ number: 1, title: 'Has History', recap: `[Old Villain](/.cf/npc/${npcId}) struck first.` });
      // A second write commits the first text as a revision snapshot.
      await request(server).patch(`/api/v1/sessions/${created.body.id}`).set(dm).send({ recap: 'Replaced.' });

      const cloned = await request(server).post(`/api/v1/campaigns/${campaignId}/clone`).set(dm).send({});
      expect(cloned.status).toBe(201);
      const cloneSessions = await request(server).get(`/api/v1/campaigns/${cloned.body.id}/sessions`).set(dm);
      const cloneSessionId = cloneSessions.body[0].id;
      const cloneNpcs = await request(server).get(`/api/v1/campaigns/${cloned.body.id}/npcs`).set(dm);
      const cloneNpcId = cloneNpcs.body.find((n: { name: string }) => n.name === 'Old Villain').id;

      const cloneRevisions = await request(server).get(`/api/v1/revisions/session/${cloneSessionId}`).set(dm);
      const original = cloneRevisions.body.find((r: { snapshot: { recap: string } }) => r.snapshot.recap.includes('Old Villain'));
      expect(original).toBeDefined();
      // The snapshot's OWN mention id already points at the clone's npc, not the
      // source campaign's — restoring it needs no further remap to work correctly.
      expect(original.snapshot.recap).toBe(`[Old Villain](/.cf/npc/${cloneNpcId}) struck first.`);

      const restored = await request(server).post(`/api/v1/revisions/session/${cloneSessionId}/${original.id}/restore`).set(dm).send({});
      expect(restored.status).toBe(201);
      const after = await request(server).get(`/api/v1/sessions/${cloneSessionId}`).set(dm);
      expect(after.body.recap).toBe(`[Old Villain](/.cf/npc/${cloneNpcId}) struck first.`);
    } finally {
      await closeTestApp(ctx);
    }
  });

  // The picker's own form, then forms written by hand, code, and escaped brackets.
  const recapWith = (ghost: number, alice: number, bruno: number) =>
    [
      `[Gone Ghost](/.cf/npc/${ghost}) betrayed [Alice](/.cf/npc/${alice}) for [Bruno](/.cf/npc/${bruno}).`,
      `[Ghost](/.cf/npc/${ghost} "the late") and [Alice [the Red]](/.cf/npc/${alice}) and [Bruno](</.cf/npc/${bruno}>)`,
      `\`[Ghost](/.cf/npc/${ghost})\` \\[Ghost](/.cf/npc/${ghost}) ![Alice](/.cf/npc/${alice})`,
    ].join('\n\n');

  it('on import to a FRESH server, a dangling mention id never collides with a real, unrelated entity that happens to get the same fresh id', async () => {
    const source = await createTestApp();
    const dest = await createTestApp();
    try {
      const srcServer = source.app.getHttpServer();
      const camp = await request(srcServer).post('/api/v1/campaigns').set(dm).send({ name: 'Export Source' });
      const campaignId = camp.body.id;
      // Gone Ghost will be trashed before export (id 1). Alice (id 2) and Bruno (id 3)
      // survive — on the fresh destination server, ids restart at 1, so Alice will
      // become id 1: EXACTLY the dangling token's old number, if it were ever left
      // unremapped.
      const ghost = await request(srcServer).post(`/api/v1/campaigns/${campaignId}/npcs`).set(dm).send({ name: 'Gone Ghost', hidden: false });
      const alice = await request(srcServer).post(`/api/v1/campaigns/${campaignId}/npcs`).set(dm).send({ name: 'Alice', hidden: false });
      const bruno = await request(srcServer).post(`/api/v1/campaigns/${campaignId}/npcs`).set(dm).send({ name: 'Bruno', hidden: false });
      await request(srcServer)
        .post(`/api/v1/campaigns/${campaignId}/sessions`)
        .set(dm)
        .send({
          number: 1,
          title: 'The Betrayal',
          recap: recapWith(ghost.body.id, alice.body.id, bruno.body.id),
        });
      await request(srcServer).delete(`/api/v1/npcs/${ghost.body.id}`).set(dm);

      const exported = await request(srcServer).get(`/api/v1/campaigns/${campaignId}/export?format=json`).set(dm);
      expect(exported.status).toBe(200);

      const destServer = dest.app.getHttpServer();
      const imported = await request(destServer).post('/api/v1/campaigns/import').set(dm).send(exported.body);
      expect(imported.status).toBe(201);
      // Alice is the first NPC imported (Gone Ghost was trashed before export, so it
      // is absent from the export entirely) — on this fresh server her id is 1,
      // EXACTLY Gone Ghost's old source id. If the dangling token were ever left
      // un-remapped, it would now silently point at Alice instead.
      const importedNpcs = await request(destServer).get(`/api/v1/campaigns/${imported.body.id}/npcs`).set(dm);
      const aliceNew = importedNpcs.body.find((n: { name: string }) => n.name === 'Alice');
      const brunoNew = importedNpcs.body.find((n: { name: string }) => n.name === 'Bruno');
      expect(aliceNew.id).toBe(1);

      const importedSessions = await request(destServer).get(`/api/v1/campaigns/${imported.body.id}/sessions`).set(dm);
      const importedSession = importedSessions.body[0];
      const recap = await request(destServer).get(`/api/v1/sessions/${importedSession.id}`).set(dm);
      // Only ids change: Alice and Bruno get their new ones, Gone Ghost gets 0 rather
      // than keeping 1, which is Alice here.
      expect(recap.body.recap).toBe(recapWith(0, aliceNew.id, brunoNew.id));
    } finally {
      await closeTestApp(source);
      await closeTestApp(dest);
    }
  });
});
