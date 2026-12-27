import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import type { ConditionInstance } from '@campfire/schema';
import { createTestAppNoDevAuth, closeTestApp, type TestAppContext } from './test-app';
import { MembersService } from '../src/modules/membership/members.service';
import { DB, type DrizzleDb } from '../src/db/db.module';
import {
  characters as charactersTable,
  comments,
  entityRevisions,
  notes,
  sessionRsvps,
} from '../src/db/schema';
import { sheetConditionWriteSetFromInstances } from '../src/common/conditions';

// Minimal valid 1x1 PNG — same fixture as attachments/export specs.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108020000009077' +
    '53de0000000c4944415408d763f8ffff3f0005fe02fea1399e1e0000000049454e44ae426082',
  'hex',
);

/** GET a route as a raw Buffer (supertest's default parser mangles binary). */
async function getBuffer(agent: ReturnType<typeof request.agent>, url: string) {
  return agent
    .get(url)
    .buffer(true)
    .parse((response, callback) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => callback(null, Buffer.concat(chunks)));
    });
}

/**
 * Issue #120 — make the one-way export round-trippable.
 * POST /campaigns/import accepts a Campfire JSON export document and recreates the
 * campaign with FRESH ids and every intra-campaign reference remapped (location
 * nesting, npc→location, quest parent/giver, combatant→character, note entity
 * links, currentLocationId). Seed a campaign with cross-references, export it,
 * import it, and assert the new campaign carries the same entities with remapped
 * references and no id collisions with the source.
 */
describe('campaign import (e2e, real cookie sessions)', () => {
  let ctx: TestAppContext;
  let db: DrizzleDb;
  let dmAgent: ReturnType<typeof request.agent>;
  let playerAgent: ReturnType<typeof request.agent>;
  let campaignId: number;
  let locationId: number;
  let childLocationId: number;
  let npcId: number;
  let questId: number;
  let characterId: number;
  let encounterId: number;
  let factionId: number;
  let sessionId: number;
  let exportDoc: Record<string, unknown>;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    db = ctx.app.get(DB);
    const server = ctx.app.getHttpServer();

    dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'import-dm', password: 'dm-password-1' });

    const createPlayer = await dmAgent.post('/api/v1/users').send({ username: 'import-player', password: 'player-password-1', serverRole: 'user' });
    const playerId = createPlayer.body.id;
    playerAgent = request.agent(server);
    await playerAgent.post('/api/v1/auth/login').send({ username: 'import-player', password: 'player-password-1' });

    const campRes = await dmAgent.post('/api/v1/campaigns').send({ name: 'Source Campaign', description: 'To be exported and re-imported.' });
    campaignId = campRes.body.id;
    await dmAgent.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: playerId, role: 'player' });

    // World prep with cross-references: parent location -> child location, npc in location,
    // quest given by npc + an objective.
    const locRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/locations`).send({ name: 'The Region', dmSecret: 'ley lines' });
    locationId = locRes.body.id;
    const childRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/locations`).send({ name: 'The Keep', parentId: locationId });
    childLocationId = childRes.body.id;
    await dmAgent.post(`/api/v1/locations/${locationId}/discover`).send({ status: 'explored' });
    await dmAgent.patch(`/api/v1/campaigns/${campaignId}`).send({ currentLocationId: locationId });

    const npcRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/npcs`).send({ name: 'Guildmaster', locationId: childLocationId, dmSecret: 'a doppelganger' });
    npcId = npcRes.body.id;

    const questRes = await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/quests`)
      // #754: quests are private-by-default now; this quest must be player-visible so
      // the party can add the shared note + in-character comment exercised below.
      .send({ title: 'The Heist', giverNpcId: npcId, dmSecret: 'the vault is a trap', hidden: false });
    questId = questRes.body.id;
    const objRes = await dmAgent.post(`/api/v1/quests/${questId}/objectives`).send({ text: 'Case the vault' });
    await dmAgent.patch(`/api/v1/quests/${questId}/objectives/${objRes.body.id}`).send({ done: true });
    await dmAgent.post(`/api/v1/quests/${questId}/status`).send({ status: 'active' });

    // Play state: session, character, encounter+combatant, a shared note linked to the quest.
    const sessionRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/sessions`).send({ number: 1, recap: 'The crew assembled.' });
    sessionId = sessionRes.body.id;
    const charRes = await playerAgent.post(`/api/v1/campaigns/${campaignId}/characters`).send({
      name: 'Rogue',
      className: 'Thief',
      level: 3,
      status: 'active',
      portraitUrl: 'https://images.example.test/rogue.png',
      // Issue #2144: sheet mechanics that must survive the round trip. Weapon training is the
      // term an equipped weapon's derived attack bonus is built from.
      skills: { Stealth: 'expertise' },
      saveRanks: { DEX: 'master' },
      weaponProficiencies: { martial: 'proficient', longsword: 'expert' },
    });
    characterId = charRes.body.id;
    const encRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Vault Guards' });
    encounterId = encRes.body.id;
    await dmAgent.post(`/api/v1/encounters/${encRes.body.id}/combatants`).send({ kind: 'monster', name: 'Guard', hpMax: 11 });

    // Issue #436: faction + encounter note anchors, scheduled session + RSVP, attendance.
    const factionRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/factions`).send({ name: 'Thieves Guild' });
    factionId = factionRes.body.id;
    await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/notes`)
      .send({ body: 'Guild contact: Raven', visibility: 'dm_shared', entityType: 'faction', entityId: factionId });
    await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/notes`)
      .send({ body: 'Guard patrol pattern', visibility: 'dm_shared', entityType: 'encounter', entityId: encounterId });
    const scheduleRes = await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/schedule`)
      .send({ scheduledAt: '2099-07-01T20:00:00.000Z', title: 'Heist night', notes: 'Dark moon' });
    await dmAgent.put(`/api/v1/schedule/${scheduleRes.body.id}/rsvp`).send({ status: 'yes', note: 'GM confirms' });
    await playerAgent.put(`/api/v1/schedule/${scheduleRes.body.id}/rsvp`).send({ status: 'maybe', note: 'Checking schedule' });
    // Issue #504: cancelling retains the row, so a cancelled night now reaches the export.
    const cancelledScheduleRes = await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/schedule`)
      .send({ scheduledAt: '2099-07-08T20:00:00.000Z', title: 'Called off night' });
    await dmAgent.delete(`/api/v1/schedule/${cancelledScheduleRes.body.id}`).send({ reason: 'Snowed in' });
    await dmAgent.put(`/api/v1/sessions/${sessionId}/attendance`).send({ characterIds: [characterId] });

    await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/notes`)
      .send({ body: 'Quest intel for the party', visibility: 'party_shared', entityType: 'quest', entityId: questId });
    const rootComment = await playerAgent
      .post(`/api/v1/campaigns/${campaignId}/comments`)
      .send({
        entityType: 'quest',
        entityId: questId,
        body: 'Rogue takes point.',
        inCharacter: true,
        characterId,
      });
    await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/comments`)
      .send({ entityType: 'quest', entityId: questId, parentId: rootComment.body.id, body: 'The corridor is trapped.' });

    // Policy is portable configuration; capability rows/tokens are not.
    await dmAgent.put(`/api/v1/campaigns/${campaignId}/session-shares/policy`).send({ enabled: false });

    // The export document is the import contract.
    const exportRes = await dmAgent.get(`/api/v1/campaigns/${campaignId}/export?format=json`);
    exportDoc = exportRes.body;
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  it('imports the export into a brand-new campaign with fresh ids and remapped references', async () => {
    const res = await dmAgent.post('/api/v1/campaigns/import').send(exportDoc);
    expect(res.status).toBe(201);
    const imported = res.body;
    expect(imported.id).not.toBe(campaignId);
    expect(imported.name).toBe('Source Campaign');
    expect(imported.description).toBe('To be exported and re-imported.');
    expect(imported.status).toBe('active');
    expect(imported.publicRecapSharingEnabled).toBe(false);
    // Attachments aren't recreated from a JSON export.
    expect(imported.mapAttachmentId).toBeNull();
    // Issue #841: imported campaign's denormalized session stats are recomputed from live rows.
    expect(imported.sessionCount).toBe(1);
    expect(imported.latestSessionNumber).toBe(1);

    // Locations: both copied, nesting parentId remapped, no id collision with source.
    const locs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/locations`);
    expect(locs.body.length).toBe(2);
    const region = locs.body.find((l: { name: string }) => l.name === 'The Region');
    const keep = locs.body.find((l: { name: string }) => l.name === 'The Keep');
    expect(region).toBeDefined();
    expect(keep).toBeDefined();
    expect(region.id).not.toBe(locationId);
    expect(keep.id).not.toBe(childLocationId);
    expect(region.dmSecret).toBe('ley lines');
    expect(region.status).toBe('explored');
    // Child's parentId points at the newly-imported parent, not the source id.
    expect(keep.parentId).toBe(region.id);
    // campaign.currentLocationId remapped to the imported region.
    expect(imported.currentLocationId).toBe(region.id);

    // NPCs: locationId remapped to the imported child location.
    const importedNpcs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/npcs`);
    expect(importedNpcs.body.length).toBe(1);
    const npc = importedNpcs.body[0];
    expect(npc.id).not.toBe(npcId);
    expect(npc.locationId).toBe(keep.id);
    expect(npc.dmSecret).toBe('a doppelganger');

    // Quests: giverNpcId remapped, status + objective preserved, fresh id.
    const importedQuests = await dmAgent.get(`/api/v1/campaigns/${imported.id}/quests`);
    expect(importedQuests.body.length).toBe(1);
    const qListItem = importedQuests.body[0];
    const importedQuest = await dmAgent.get(`/api/v1/quests/${qListItem.id}`);
    expect(importedQuest.status).toBe(200);
    const q = importedQuest.body;
    expect(q.id).not.toBe(questId);
    expect(q.status).toBe('active');
    expect(q.dmSecret).toBe('the vault is a trap');
    expect(q.giverNpcId).toBe(npc.id);
    expect(q.objectives.length).toBe(1);
    expect(q.objectives[0].text).toBe('Case the vault');
    expect(q.objectives[0].done).toBe(true);

    // Sessions + characters copied.
    const sessions = await dmAgent.get(`/api/v1/campaigns/${imported.id}/sessions`);
    expect(sessions.body.length).toBe(1);
    expect((await dmAgent.get(`/api/v1/sessions/${sessions.body[0].id}/shares`)).body).toEqual([]);
    const chars = await dmAgent.get(`/api/v1/campaigns/${imported.id}/characters`);
    expect(chars.body.length).toBe(1);
    expect(chars.body[0].name).toBe('Rogue');
    expect(chars.body[0].level).toBe(3);
    expect(chars.body[0].id).not.toBe(characterId);
    // Imported PCs come in unowned.
    expect(chars.body[0].ownerUserId).toBeNull();
    // Safe remote portraits survive JSON import (issue #524 / CodeRabbit on #1229).
    expect(chars.body[0].portraitUrl).toBe('https://images.example.test/rogue.png');
    // Issue #2144 review (chatgpt-codex-connector P2): both halves of the round trip. The
    // export profile has to CARRY weapon training and the import has to WRITE it — omitting
    // either silently resets the column to `{}`, so every equipped weapon on the imported
    // sheet derives as untrained with nothing to show it happened.
    expect(chars.body[0].skills).toEqual({ Stealth: 'expertise' });
    expect(chars.body[0].saveRanks).toEqual({ DEX: 'master' });
    expect(chars.body[0].weaponProficiencies).toEqual({ martial: 'proficient', longsword: 'expert' });

    // Encounters + combatants copied; the character combatant's characterId remapped.
    const encs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/encounters`);
    expect(encs.body.length).toBe(1);
    const encDetail = await dmAgent.get(`/api/v1/encounters/${encs.body[0].id}`);
    const guard = encDetail.body.combatants.find((c: { name: string }) => c.name === 'Guard');
    expect(guard).toBeDefined();
    const rogueCombatant = encDetail.body.combatants.find((c: { kind: string }) => c.kind === 'character');
    expect(rogueCombatant).toBeDefined();
    expect(rogueCombatant.characterId).toBe(chars.body[0].id);

    // Notes: shared note copied with its entity link remapped to the imported quest.
    const importedNotes = await dmAgent.get(`/api/v1/campaigns/${imported.id}/notes`);
    const shared = importedNotes.body.items.find((n: { body: string }) => n.body === 'Quest intel for the party');
    expect(shared).toBeDefined();
    expect(shared.entityType).toBe('quest');
    expect(shared.entityId).toBe(q.id);

    // Issue #436: faction + encounter note anchors remapped on import.
    const factionNote = importedNotes.body.items.find((n: { body: string }) => n.body === 'Guild contact: Raven');
    const encounterNote = importedNotes.body.items.find((n: { body: string }) => n.body === 'Guard patrol pattern');
    const importedFactions = await dmAgent.get(`/api/v1/campaigns/${imported.id}/factions`);
    const importedEncs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/encounters`);
    expect(factionNote).toMatchObject({ entityType: 'faction', entityId: importedFactions.body[0].id });
    expect(encounterNote).toMatchObject({ entityType: 'encounter', entityId: importedEncs.body[0].id });

    // Scheduled sessions + RSVPs round-trip with remapped schedule ids.
    expect(Array.isArray(exportDoc.scheduledSessions)).toBe(true);
    const schedules = await dmAgent.get(`/api/v1/campaigns/${imported.id}/schedule`);
    expect(schedules.body.length).toBe(2);
    const importedHeist = schedules.body.find((s: { title: string }) => s.title === 'Heist night');
    expect(importedHeist).toBeDefined();
    expect(importedHeist.status).toBe('scheduled');
    expect(importedHeist.rsvps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'yes', note: 'GM confirms' }),
        expect.objectContaining({ status: 'maybe', note: 'Checking schedule' }),
      ]),
    );

    // Issue #504: the cancelled lifecycle state round-trips. Importing it back as a LIVE
    // night would resurrect a called-off game into Upcoming, the reminder sweep and the
    // ICS feed. `cancelledBy` is an install-local user id, so it is deliberately dropped.
    const importedCancelled = schedules.body.find((s: { title: string }) => s.title === 'Called off night');
    expect(importedCancelled).toMatchObject({
      status: 'cancelled',
      cancellationReason: 'Snowed in',
      cancelledBy: null,
      sessionId: null,
    });
    const importedUpcoming = await dmAgent.get(`/api/v1/campaigns/${imported.id}/schedule/upcoming`);
    expect(importedUpcoming.body.map((s: { title: string }) => s.title)).toEqual(['Heist night']);

    // Session attendance remapped to imported session + character ids.
    const attendance = await dmAgent.get(`/api/v1/sessions/${sessions.body[0].id}/attendance`);
    expect(attendance.body).toEqual([
      expect.objectContaining({ characterId: chars.body[0].id, characterName: 'Rogue' }),
    ]);

    // Comments round-trip with anchor/parent/character ids remapped and immutable
    // character display history preserved. Import ownership moves to the importer
    // so source account ids cannot alias unrelated users on this install.
    const importedComments = await dmAgent
      .get(`/api/v1/campaigns/${imported.id}/comments`)
      .query({ entityType: 'quest', entityId: q.id });
    expect(importedComments.status).toBe(200);
    const importedDiscussion = importedComments.body as {
      items: Array<{ root: Record<string, unknown>; replies: Array<Record<string, unknown>> }>;
      totalComments: number;
    };
    const importedFlat = importedDiscussion.items.flatMap((thread) => [thread.root, ...thread.replies]) as Array<{
      body: string;
      id: number;
      parentId?: number | null;
      characterId?: number;
      characterName?: string;
      characterAvatarUrl?: string;
      authorName?: string;
    }>;
    expect(importedDiscussion.totalComments).toBe(2);
    expect(importedFlat).toHaveLength(2);
    const spoken = importedFlat.find((c) => c.body === 'Rogue takes point.');
    const reply = importedFlat.find((c) => c.body === 'The corridor is trapped.');
    expect(spoken).toMatchObject({
      characterId: chars.body[0].id,
      characterName: 'Rogue',
      characterAvatarUrl: 'https://images.example.test/rogue.png',
      authorName: 'import-player',
    });
    expect(reply!.parentId).toBe(spoken!.id);

    // #842: copied attribution is deliberately marked as import-local provenance,
    // rather than inferred later from a name that may collide with a real account.
    const [noteAttribution, commentAttribution, rsvpAttribution, revisionAttribution] = await Promise.all([
      db.select({ imported: notes.authorImported }).from(notes).where(eq(notes.campaignId, imported.id)),
      db.select({ imported: comments.authorImported }).from(comments).where(eq(comments.campaignId, imported.id)),
      db
        .select({ imported: sessionRsvps.userImported, userId: sessionRsvps.userId })
        .from(sessionRsvps)
        .where(eq(sessionRsvps.scheduledSessionId, importedHeist.id)),
      db
        .select({ authorImported: entityRevisions.authorImported, replacedByImported: entityRevisions.replacedByImported })
        .from(entityRevisions)
        .where(eq(entityRevisions.campaignId, imported.id)),
    ]);
    expect(noteAttribution).not.toHaveLength(0);
    expect(commentAttribution).not.toHaveLength(0);
    expect(rsvpAttribution).toEqual([
      { imported: true, userId: `imported-rsvp:${imported.id}:${importedHeist.id}:0` },
      { imported: true, userId: `imported-rsvp:${imported.id}:${importedHeist.id}:1` },
    ]);
    expect(revisionAttribution).not.toHaveLength(0);
    expect(noteAttribution.every((row) => row.imported)).toBe(true);
    expect(commentAttribution.every((row) => row.imported)).toBe(true);
    expect(revisionAttribution.every((row) => row.authorImported && row.replacedByImported)).toBe(true);

    // The source campaign is untouched — import never mutates it.
    const sourceLocs = await dmAgent.get(`/api/v1/campaigns/${campaignId}/locations`);
    expect(sourceLocs.body.length).toBe(2);

    // Members are NOT imported — the source player has no access to the import.
    const playerView = await playerAgent.get(`/api/v1/campaigns/${imported.id}`);
    expect(playerView.status).toBe(403);
  });

  // Issue #2144 review (chatgpt-codex-connector P2) coverage gap: the full-backup round trip
  // above proves `weaponProficiencies` survives `importCampaign`'s write, but `backup` is the
  // one profile that is NOT projected through `PUBLISHABLE_FIELDS` (export-profiles.ts) — so
  // it cannot catch the allowlist omission that was the OTHER half of this same finding.
  // `handoff`/`publish` project every character through an explicit field list, and the fix
  // added `weaponProficiencies` there too; this is the test that actually exercises that path,
  // the same way issue #1910's speed fix needed both a backup AND a projected round trip.
  it('weapon training survives a PROJECTED (handoff profile) export -> import round-trip, not just a full backup', async () => {
    const projected = await dmAgent.get(`/api/v1/campaigns/${campaignId}/export?format=json&profile=handoff`);
    expect(projected.status).toBe(200);
    const exportedChar = (projected.body.characters as Array<{ id: number; weaponProficiencies: Record<string, string> }>).find(
      (c) => c.id === characterId,
    );
    expect(exportedChar?.weaponProficiencies).toEqual({ martial: 'proficient', longsword: 'expert' });

    const res = await dmAgent.post('/api/v1/campaigns/import').send(projected.body);
    expect(res.status).toBe(201);
    const imported = res.body;

    const chars = await dmAgent.get(`/api/v1/campaigns/${imported.id}/characters`);
    const importedChar = chars.body.find((c: { name: string }) => c.name === 'Rogue');
    expect(importedChar).toBeDefined();
    expect(importedChar.weaponProficiencies).toEqual({ martial: 'proficient', longsword: 'expert' });
    expect(importedChar.saveRanks).toEqual({ DEX: 'master' });
  });

  it('a second import yields another independent campaign (no id collisions across imports)', async () => {
    const first = await dmAgent.post('/api/v1/campaigns/import').send(exportDoc);
    const second = await dmAgent.post('/api/v1/campaigns/import').send(exportDoc);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body.id).not.toBe(second.body.id);

    const firstQuests = await dmAgent.get(`/api/v1/campaigns/${first.body.id}/quests`);
    const secondQuests = await dmAgent.get(`/api/v1/campaigns/${second.body.id}/quests`);
    expect(firstQuests.body[0].id).not.toBe(secondQuests.body[0].id);
  });

  it('imports a publish-shaped document as a pristine module with zeroed session stats', async () => {
    // The publish profile sets sessionCount/latestSessionNumber to 0 and strips
    // session played state. Re-import should keep those pristine values instead
    // of recomputing them from the session rows (#841).
    const publishDoc = JSON.parse(JSON.stringify(exportDoc)) as Record<string, unknown>;
    const campaign = publishDoc.campaign as Record<string, unknown>;
    campaign.sessionCount = 0;
    campaign.latestSessionNumber = 0;
    publishDoc.sessions = (publishDoc.sessions as Array<Record<string, unknown>>).map((s) => ({
      number: s.number,
      title: s.title,
    }));

    const res = await dmAgent.post('/api/v1/campaigns/import').send(publishDoc);
    expect(res.status).toBe(201);
    const imported = res.body;
    expect(imported.sessionCount).toBe(0);
    expect(imported.latestSessionNumber).toBe(0);

    // The planned session row still travels so the module is playable; only the
    // denormalized position stays reset.
    const sessions = await dmAgent.get(`/api/v1/campaigns/${imported.id}/sessions`);
    expect(sessions.body.length).toBe(1);
    expect(sessions.body[0].number).toBe(1);
  });

  it('accepts a name override', async () => {
    const res = await dmAgent.post('/api/v1/campaigns/import').send({ ...exportDoc, name: 'Renamed Import' });
    expect(res.status).toBe(201);
    expect(res.body.name).toBe('Renamed Import');
  });

  it('400 on a body with no campaign object', async () => {
    const res = await dmAgent.post('/api/v1/campaigns/import').send({ quests: [] });
    expect(res.status).toBe(400);
  });

  it('imports a minimal document (campaign only, no entity arrays)', async () => {
    const res = await dmAgent.post('/api/v1/campaigns/import').send({ campaign: { name: 'Bare Bones' } });
    expect(res.status).toBe(201);
    expect(res.body.name).toBe('Bare Bones');
    const locs = await dmAgent.get(`/api/v1/campaigns/${res.body.id}/locations`);
    expect(locs.body.length).toBe(0);
  });
});

/**
 * Issue #236 — the ZIP export is round-trippable: importing the mdzip recreates the
 * attachment ROWS and their BYTES on disk, and remaps every reference (campaign
 * mapAttachmentId, character portraitUrl, encounter battle-map mapAttachmentId) to
 * the fresh attachment ids instead of dropping them. Seed a campaign with a map, a
 * portrait and a battle-map encounter, export it as a zip, import that zip, and
 * assert the maps/portraits survive.
 */
describe('campaign ZIP import — attachments round-trip (e2e)', () => {
  let ctx: TestAppContext;
  let dmAgent: ReturnType<typeof request.agent>;
  let campaignId: number;
  let mapAttachmentId: number;
  let portraitAttachmentId: number;
  let battleMapAttachmentId: number;
  let encounterId: number;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const server = ctx.app.getHttpServer();

    dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'zip-dm', password: 'dm-password-1' });

    const campRes = await dmAgent.post('/api/v1/campaigns').send({ name: 'Zip Source', description: 'Has maps and portraits.' });
    campaignId = campRes.body.id;

    // Campaign map.
    const mapUpload = await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/attachments`)
      .field('kind', 'map')
      .field('title', 'Overworld atlas').field('caption', 'Known roads').field('altText', 'A labelled fantasy overworld')
      .field('creator', 'Cartographer').field('sourceUrl', 'https://example.test/atlas').field('license', 'Custom table licence')
      .field('rights', 'Table use').field('attribution', 'Cartographer — Custom table licence')
      .attach('file', TINY_PNG, { filename: 'overworld.png', contentType: 'image/png' });
    mapAttachmentId = mapUpload.body.id;
    await dmAgent.patch(`/api/v1/campaigns/${campaignId}`).send({ mapAttachmentId });

    // Character portrait.
    const portraitUpload = await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/attachments`)
      .field('kind', 'portrait')
      .attach('file', TINY_PNG, { filename: 'hero.png', contentType: 'image/png' });
    portraitAttachmentId = portraitUpload.body.id;
    await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/characters`)
      .send({ name: 'Portrait Hero', portraitUrl: `/api/v1/attachments/${portraitAttachmentId}/file` });

    // Encounter with a battle map (issue #39).
    const battleUpload = await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/attachments`)
      .field('kind', 'map')
      .attach('file', TINY_PNG, { filename: 'dungeon.png', contentType: 'image/png' });
    battleMapAttachmentId = battleUpload.body.id;
    const encRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Dungeon Fight' });
    encounterId = encRes.body.id;
    await dmAgent.patch(`/api/v1/encounters/${encounterId}`).send({ mapAttachmentId: battleMapAttachmentId, gridSize: 5 });
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  it('imports the zip export, recreating attachment rows + bytes and remapping every map/portrait ref', async () => {
    // Export as a zip (bytes + campaign.json manifest).
    const zipRes = await getBuffer(dmAgent, `/api/v1/campaigns/${campaignId}/export?format=mdzip`);
    expect(zipRes.status).toBe(200);
    const zipBuffer = zipRes.body as Buffer;

    // Import the zip on a fresh campaign.
    const importRes = await dmAgent
      .post('/api/v1/campaigns/import/archive')
      .attach('file', zipBuffer, { filename: 'export.zip', contentType: 'application/zip' });
    expect(importRes.status).toBe(201);
    const imported = importRes.body;
    expect(imported.id).not.toBe(campaignId);
    expect(imported.name).toBe('Zip Source');

    // Campaign map: remapped to a NEW attachment id (not null, not the source id).
    expect(imported.mapAttachmentId).not.toBeNull();
    expect(imported.mapAttachmentId).not.toBe(mapAttachmentId);

    // Attachment rows recreated under the new campaign (map + portrait + battle map).
    const atts = await dmAgent.get(`/api/v1/campaigns/${imported.id}/attachments`);
    expect(atts.status).toBe(200);
    expect(atts.body.length).toBe(3);
    // Every new id differs from every source id — no collision with the source campaign.
    const sourceIds = new Set([mapAttachmentId, portraitAttachmentId, battleMapAttachmentId]);
    for (const a of atts.body) expect(sourceIds.has(a.id)).toBe(false);
    const restoredMap = atts.body.find((a: { id: number }) => a.id === imported.mapAttachmentId);
    expect(restoredMap).toMatchObject({ title: 'Overworld atlas', caption: 'Known roads', altText: 'A labelled fantasy overworld', creator: 'Cartographer', sourceUrl: 'https://example.test/atlas', license: 'Custom table licence', rights: 'Table use', attribution: 'Cartographer — Custom table licence' });
    expect(restoredMap.checksumSha256).toMatch(/^[a-f0-9]{64}$/);

    // The bytes are on disk and fetchable — and identical to what we uploaded.
    const mapFile = await getBuffer(dmAgent, `/api/v1/attachments/${imported.mapAttachmentId}/file`);
    expect(mapFile.status).toBe(200);
    expect(Buffer.compare(mapFile.body as Buffer, TINY_PNG)).toBe(0);

    // Character portrait: portraitUrl remapped to the new portrait attachment (not null).
    const chars = await dmAgent.get(`/api/v1/campaigns/${imported.id}/characters`);
    const hero = chars.body.find((c: { name: string }) => c.name === 'Portrait Hero');
    expect(hero).toBeDefined();
    expect(hero.portraitUrl).not.toBeNull();
    expect(hero.portraitUrl).not.toContain(`/attachments/${portraitAttachmentId}/file`);
    const portraitMatch = hero.portraitUrl.match(/\/attachments\/(\d+)\/file$/);
    expect(portraitMatch).not.toBeNull();
    const newPortraitId = Number(portraitMatch[1]);
    const portraitFile = await getBuffer(dmAgent, `/api/v1/attachments/${newPortraitId}/file`);
    expect(portraitFile.status).toBe(200);
    expect(Buffer.compare(portraitFile.body as Buffer, TINY_PNG)).toBe(0);

    // Encounter battle map: mapAttachmentId remapped (not null), grid config carried over.
    const encs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/encounters`);
    expect(encs.body.length).toBe(1);
    const encDetail = await dmAgent.get(`/api/v1/encounters/${encs.body[0].id}`);
    expect(encDetail.body.mapAttachmentId).not.toBeNull();
    expect(encDetail.body.mapAttachmentId).not.toBe(battleMapAttachmentId);
    expect(encDetail.body.gridSize).toBe(5);
    const battleFile = await getBuffer(dmAgent, `/api/v1/attachments/${encDetail.body.mapAttachmentId}/file`);
    expect(battleFile.status).toBe(200);

    // The source campaign is untouched — its map still points at its own attachment.
    const sourceCamp = await dmAgent.get(`/api/v1/campaigns/${campaignId}`);
    expect(sourceCamp.body.mapAttachmentId).toBe(mapAttachmentId);
  });

  it('skips crafted archive attachment metadata with an unsafe source URL', async () => {
    const zipRes = await getBuffer(dmAgent, `/api/v1/campaigns/${campaignId}/export?format=mdzip`);
    const zip = await JSZip.loadAsync(zipRes.body as Buffer);
    const manifest = JSON.parse(await zip.file('campaign.json')!.async('string'));
    manifest.attachments[0].sourceUrl = 'javascript:alert(1)';
    zip.file('campaign.json', JSON.stringify(manifest));
    const crafted = await zip.generateAsync({ type: 'nodebuffer' });
    const importRes = await dmAgent.post('/api/v1/campaigns/import/archive').attach('file', crafted, { filename: 'unsafe.zip', contentType: 'application/zip' });
    expect(importRes.status).toBe(201);
    const atts = await dmAgent.get(`/api/v1/campaigns/${importRes.body.id}/attachments`);
    expect(atts.body.some((a: { title: string }) => a.title === 'Overworld atlas')).toBe(false);
  });

  // Issue #630: Unicode attachment filenames must survive export → import and
  // still emit RFC 5987 Content-Disposition on the restored file.
  it('preserves Unicode attachment filenames across export/restore', async () => {
    const unicodeName = '地図🎉.png';
    const campRes = await dmAgent.post('/api/v1/campaigns').send({ name: 'Unicode Filename Source' });
    expect(campRes.status).toBe(201);
    const srcId = campRes.body.id as number;

    const up = await dmAgent
      .post(`/api/v1/campaigns/${srcId}/attachments`)
      .field('kind', 'image')
      .attach('file', TINY_PNG, { filename: unicodeName, contentType: 'image/png' });
    expect(up.status).toBe(201);
    expect(up.body.filename).toBe(unicodeName);

    const zipRes = await getBuffer(dmAgent, `/api/v1/campaigns/${srcId}/export?format=mdzip`);
    expect(zipRes.status).toBe(200);

    const importRes = await dmAgent
      .post('/api/v1/campaigns/import/archive')
      .attach('file', zipRes.body as Buffer, { filename: 'export.zip', contentType: 'application/zip' });
    expect(importRes.status).toBe(201);

    const atts = await dmAgent.get(`/api/v1/campaigns/${importRes.body.id}/attachments`);
    expect(atts.status).toBe(200);
    const restored = atts.body.find((a: { filename: string }) => a.filename === unicodeName);
    expect(restored).toBeDefined();

    const fileRes = await getBuffer(dmAgent, `/api/v1/attachments/${restored.id}/file`);
    expect(fileRes.status).toBe(200);
    const disposition = String(fileRes.headers['content-disposition']);
    expect(disposition).toContain("filename*=UTF-8''");
    expect(disposition).toContain(encodeURIComponent(unicodeName));
    expect(disposition).not.toMatch(/filename="%/);
  });

  it('rejects a non-zip upload with 400', async () => {
    const res = await dmAgent
      .post('/api/v1/campaigns/import/archive')
      .attach('file', Buffer.from('not a zip'), { filename: 'nope.zip', contentType: 'application/zip' });
    expect(res.status).toBe(400);
  });

  it('400 when the archive lacks campaign.json (a plain zip, not a Campfire export)', async () => {
    // Build a minimal valid zip with no campaign.json.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const JSZip = require('jszip');
    const zip = new JSZip();
    zip.file('readme.txt', 'hello');
    const buf: Buffer = await zip.generateAsync({ type: 'nodebuffer' });
    const res = await dmAgent
      .post('/api/v1/campaigns/import/archive')
      .attach('file', buf, { filename: 'plain.zip', contentType: 'application/zip' });
    expect(res.status).toBe(400);
  });
});

/**
 * Issue #266 — export/import previously dropped whole entity types WHOLESALE: factions,
 * the storyline arc/beat/branch graph, the timeline (events + current in-world date),
 * the session-zero charter, and party inventory/treasury. A DM's export (backup or
 * migration) silently lost every one of them. Seed a campaign with all of these plus
 * their intra-campaign references (npc -> faction, branch -> next beat, character-owned
 * inventory item), export it, re-import it, and assert each type survives with fresh
 * ids and every reference remapped to the imported entity — never a stale source id.
 */
describe('campaign import — issue #266 entity types round-trip (e2e)', () => {
  let ctx: TestAppContext;
  let dmAgent: ReturnType<typeof request.agent>;
  let campaignId: number;
  let factionId: number;
  let npcId: number;
  let arcId: number;
  let beat1Id: number;
  let beat2Id: number;
  let characterId: number;
  let exportDoc: Record<string, unknown>;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const server = ctx.app.getHttpServer();

    dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'i266-dm', password: 'dm-password-1' });

    const campRes = await dmAgent.post('/api/v1/campaigns').send({ name: 'Full World', description: 'Everything the export used to drop.' });
    campaignId = campRes.body.id;

    // Faction + an NPC that belongs to it (npc.factionId is the cross-ref to remap).
    const facRes = await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/factions`)
      .send({ name: 'The Ashen Hand', kind: 'guild', goals: 'Control the docks', dmSecret: 'A demon pulls its strings', reputation: 25 });
    factionId = facRes.body.id;
    const npcRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/npcs`).send({ name: 'Silas', factionId });
    npcId = npcRes.body.id;

    // Timeline: an event + the campaign's current in-world date.
    await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/timeline`)
      .send({ title: 'The Sundering', inWorldDate: '3rd of Flamerule', body: 'The sky cracked.', dmSecret: 'It was the party’s fault' });
    await dmAgent.put(`/api/v1/campaigns/${campaignId}/timeline/calendar`).send({ currentDate: '5th of Flamerule, 1492 DR', note: 'Two moons.' });

    // Storyline graph: an arc with two beats and a branch from beat1 -> beat2
    // (toBeatId is an intra-campaign ref that must remap to the imported beat).
    const arcRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/arcs`).send({ title: 'Rise of the Hand', summary: 'The guild ascends.' });
    arcId = arcRes.body.id;
    await dmAgent.patch(`/api/v1/arcs/${arcId}`).send({ summary: 'The guild seizes the docks.' });
    const beat1Res = await dmAgent.post(`/api/v1/arcs/${arcId}/beats`).send({ title: 'The Offer', body: 'They approach the party.' });
    beat1Id = beat1Res.body.id;
    const beat2Res = await dmAgent.post(`/api/v1/arcs/${arcId}/beats`).send({ title: 'The Betrayal', body: 'They turn.' });
    beat2Id = beat2Res.body.id;
    await dmAgent.post(`/api/v1/beats/${beat1Id}/branches`).send({ label: 'If the party accepts', toBeatId: beat2Id });

    // Session-zero charter.
    await dmAgent
      .put(`/api/v1/campaigns/${campaignId}/session-zero`)
      .send({ lines: ['harm to children'], veils: ['on-screen torture'], safetyTools: ['X-Card'], houseRules: 'Crits max the first die.', toneAndExpectations: 'Gritty, heroic.' });

    // Inventory: a party-owned item + a character-owned item (characterId remaps), plus treasury.
    const charRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/characters`).send({ name: 'Vesper', className: 'Rogue', level: 4 });
    characterId = charRes.body.id;
    await dmAgent.post(`/api/v1/campaigns/${campaignId}/inventory`).send({ name: 'Guild Signet', qty: 1, ownerType: 'party' });
    const daggers = await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/inventory`)
      .send({ name: 'Vesper’s Daggers', qty: 2, ownerType: 'character', characterId });
    // Issue #1326 review: an equipped item + its granted action must survive export/import.
    await dmAgent.patch(`/api/v1/inventory/${daggers.body.id}`).send({
      equipped: true,
      equipSlot: 'off-hand',
      equippedAction: { name: 'Dagger Throw', kind: 'ranged', toHit: '+6', damage: '1d4+3 piercing', notes: '' },
    });
    // Issue #582: absolute { set } now requires expectedUpdatedAt (CAS). Fetch the
    // current row version first so this setup write is accepted.
    const treasuryBefore = await dmAgent.get(`/api/v1/campaigns/${campaignId}/treasury`);
    await dmAgent.patch(`/api/v1/campaigns/${campaignId}/treasury`).send({ set: { gp: 150, sp: 40 }, expectedUpdatedAt: treasuryBefore.body.updatedAt });

    const exportRes = await dmAgent.get(`/api/v1/campaigns/${campaignId}/export?format=json`);
    exportDoc = exportRes.body;
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  it('export carries every previously-dropped entity type under clear top-level keys', () => {
    expect(Array.isArray(exportDoc.factions)).toBe(true);
    expect((exportDoc.factions as unknown[]).length).toBe(1);
    expect(Array.isArray(exportDoc.storyArcs)).toBe(true);
    expect((exportDoc.storyArcs as { beats: unknown[] }[])[0].beats.length).toBe(2);
    expect(Array.isArray(exportDoc.timelineEvents)).toBe(true);
    expect((exportDoc.timelineEvents as unknown[]).length).toBe(1);
    expect((exportDoc.timelineCalendar as { currentDate: string }).currentDate).toBe('5th of Flamerule, 1492 DR');
    expect((exportDoc.sessionZero as { lines: string[] }).lines).toEqual(['harm to children']);
    expect(Array.isArray(exportDoc.inventory)).toBe(true);
    expect((exportDoc.inventory as unknown[]).length).toBe(2);
    expect((exportDoc.treasury as { gp: number }).gp).toBe(150);
  });

  it('re-imports all of them into a new campaign with fresh ids and remapped references', async () => {
    const res = await dmAgent.post('/api/v1/campaigns/import').send(exportDoc);
    expect(res.status).toBe(201);
    const imported = res.body;
    expect(imported.id).not.toBe(campaignId);

    // Factions: copied with a fresh id, reputation + dmSecret preserved.
    const facs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/factions`);
    expect(facs.body.length).toBe(1);
    const fac = facs.body[0];
    expect(fac.id).not.toBe(factionId);
    expect(fac.name).toBe('The Ashen Hand');
    expect(fac.reputation).toBe(25);
    expect(fac.dmSecret).toBe('A demon pulls its strings');

    // NPC.factionId remapped to the imported faction (not the source id).
    const npcs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/npcs`);
    const silas = npcs.body.find((n: { name: string }) => n.name === 'Silas');
    expect(silas).toBeDefined();
    expect(silas.id).not.toBe(npcId);
    expect(silas.factionId).toBe(fac.id);

    // Storyline graph: arc + both beats copied; the branch's toBeatId remapped to the
    // imported "Betrayal" beat.
    const arcs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/arcs`);
    expect(arcs.body.length).toBe(1);
    const arc = arcs.body[0];
    expect(arc.id).not.toBe(arcId);
    expect(arc.beats.length).toBe(2);
    const offer = arc.beats.find((b: { title: string }) => b.title === 'The Offer');
    const betrayal = arc.beats.find((b: { title: string }) => b.title === 'The Betrayal');
    expect(offer.id).not.toBe(beat1Id);
    expect(betrayal.id).not.toBe(beat2Id);
    expect(offer.branches.length).toBe(1);
    expect(offer.branches[0].label).toBe('If the party accepts');
    expect(offer.branches[0].toBeatId).toBe(betrayal.id);
    const sourceArcRevisions = await dmAgent.get(`/api/v1/revisions/story_arc/${arcId}`);
    const importedArcRevisions = await dmAgent.get(`/api/v1/revisions/story_arc/${arc.id}`);
    expect(importedArcRevisions.body.length).toBe(sourceArcRevisions.body.length);
    expect(importedArcRevisions.body[0].snapshot.summary).toBe(sourceArcRevisions.body[0].snapshot.summary);

    // Timeline: event + current in-world date carried over.
    const events = await dmAgent.get(`/api/v1/campaigns/${imported.id}/timeline`);
    expect(events.body.items.length).toBe(1);
    expect(events.body.items[0].title).toBe('The Sundering');
    expect(events.body.items[0].dmSecret).toBe('It was the party’s fault');
    const cal = await dmAgent.get(`/api/v1/campaigns/${imported.id}/timeline/calendar`);
    expect(cal.body.currentDate).toBe('5th of Flamerule, 1492 DR');

    // Session-zero charter preserved.
    const sz = await dmAgent.get(`/api/v1/campaigns/${imported.id}/session-zero`);
    expect(sz.body.lines).toEqual(['harm to children']);
    expect(sz.body.veils).toEqual(['on-screen torture']);
    expect(sz.body.safetyTools).toEqual(['X-Card']);
    expect(sz.body.houseRules).toBe('Crits max the first die.');

    // Inventory: both items copied; the character-owned item's characterId remapped to
    // the imported character. Treasury coins carried over.
    const importedChars = await dmAgent.get(`/api/v1/campaigns/${imported.id}/characters`);
    const vesper = importedChars.body.find((c: { name: string }) => c.name === 'Vesper');
    expect(vesper.id).not.toBe(characterId);
    const inv = await dmAgent.get(`/api/v1/campaigns/${imported.id}/inventory`);
    expect(inv.body.length).toBe(2);
    const partyItem = inv.body.find((i: { name: string }) => i.name === 'Guild Signet');
    const charItem = inv.body.find((i: { name: string }) => i.name === 'Vesper’s Daggers');
    expect(partyItem.ownerType).toBe('party');
    expect(charItem.ownerType).toBe('character');
    expect(charItem.characterId).toBe(vesper.id);
    // Issue #1326 review: equip state + granted action carried through import.
    expect(charItem.equipped).toBe(true);
    expect(charItem.equipSlot).toBe('off-hand');
    expect(charItem.equippedAction).toMatchObject({ name: 'Dagger Throw', damage: '1d4+3 piercing' });
    const treasury = await dmAgent.get(`/api/v1/campaigns/${imported.id}/treasury`);
    expect(treasury.body.gp).toBe(150);
    expect(treasury.body.sp).toBe(40);

    // The source campaign is untouched.
    const sourceFacs = await dmAgent.get(`/api/v1/campaigns/${campaignId}/factions`);
    expect(sourceFacs.body[0].id).toBe(factionId);
  });
});

/**
 * Issue #1326 review (Codex/Devin) — import PRESERVES equip state (covered above) but
 * must also ENFORCE its invariants: an untrusted or hand-edited export can claim
 * equipped=true with no slot, or two items sharing one (character, slot) pair — both
 * of which InventoryService.update() refuses at the API boundary. This suite crafts a
 * permissive import document (bypassing the API's own validation entirely) and confirms
 * the import writer resolves it deterministically: the FIRST item to claim a slot (in
 * array order) wins it, everyone else importing into that same (character, slot) pair
 * lands unequipped, and an equipped item with no slot at all is unequipped too.
 */
describe('campaign import — equip-invariant enforcement (issue #1326 review)', () => {
  let ctx: TestAppContext;
  let dmAgent: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const server = ctx.app.getHttpServer();
    dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'i1326-dm', password: 'dm-password-1' });
  });
  afterAll(async () => closeTestApp(ctx));

  it('resolves duplicate equipped slots deterministically (first wins) and unequips a slotless equip claim', async () => {
    const doc = {
      campaign: { name: 'Permissive Import', ruleSystem: '', dmControlsProgression: false, dmControlsTurns: false, requireDmTurnConfirmation: false, publicRecapSharingEnabled: true, catalogPrivacy: 'private', aiExternalContentPolicy: 'blocked', narrationLanguage: 'en', status: 'active' },
      characters: [{ id: 9001, name: 'Import Hero', className: 'Fighter', level: 3, ownerUserId: null }],
      inventory: [
        // Two items claim the SAME slot on the same character — a hand-edited or
        // corrupted export the API itself would never produce.
        { id: 5001, ownerType: 'character', characterId: 9001, name: 'First Claimant', qty: 1, equipped: true, equipSlot: 'main-hand', equippedAction: { name: 'First Strike', kind: 'melee', toHit: '+5', damage: '1d8+3', notes: '' } },
        { id: 5002, ownerType: 'character', characterId: 9001, name: 'Second Claimant', qty: 1, equipped: true, equipSlot: 'main-hand', equippedAction: { name: 'Second Strike', kind: 'melee', toHit: '+4', damage: '1d6+2', notes: '' } },
        // A THIRD item is equipped=true but carries no slot at all.
        { id: 5003, ownerType: 'character', characterId: 9001, name: 'Slotless Claimant', qty: 1, equipped: true, equipSlot: null },
        // A different slot on the same character is unaffected by the conflict above.
        { id: 5004, ownerType: 'character', characterId: 9001, name: 'Off-hand Claimant', qty: 1, equipped: true, equipSlot: 'off-hand' },
      ],
    };

    const res = await dmAgent.post('/api/v1/campaigns/import').send(doc);
    expect(res.status).toBe(201);
    const imported = res.body;

    const inv = await dmAgent.get(`/api/v1/campaigns/${imported.id}/inventory`);
    const first = inv.body.find((i: { name: string }) => i.name === 'First Claimant');
    const second = inv.body.find((i: { name: string }) => i.name === 'Second Claimant');
    const slotless = inv.body.find((i: { name: string }) => i.name === 'Slotless Claimant');
    const offHand = inv.body.find((i: { name: string }) => i.name === 'Off-hand Claimant');

    // First-wins: the first row to claim main-hand keeps it equipped.
    expect(first.equipped).toBe(true);
    expect(first.equipSlot).toBe('main-hand');
    // The second claimant for the SAME slot is imported unequipped, not silently
    // dropped or duplicated — the item itself still exists.
    expect(second.equipped).toBe(false);
    expect(second.equipSlot).toBeNull();
    // equipped=true with no slot at all is invalid regardless of conflicts.
    expect(slotless.equipped).toBe(false);
    expect(slotless.equipSlot).toBeNull();
    // A different, uncontested slot on the same character is untouched.
    expect(offHand.equipped).toBe(true);
    expect(offHand.equipSlot).toBe('off-hand');

    // No two live equipped items share a (character, slot) pair — the exact invariant
    // a subsequent PATCH equip would 409 on if it were violated.
    const equippedSlots = inv.body.filter((i: { equipped: boolean }) => i.equipped).map((i: { equipSlot: string }) => i.equipSlot.toLowerCase());
    expect(new Set(equippedSlots).size).toBe(equippedSlots.length);

    // The resolution is recorded in the audit log, not silent.
    const audit = await dmAgent.get(`/api/v1/campaigns/${imported.id}/audit`);
    const importEntry = audit.body.find((e: { action: string }) => e.action === 'campaign.import');
    expect(importEntry.detail).toContain('auto-unequipped 2 inventory items with an invalid or conflicting equip slot');
  });

  // Issue #1326 review (coordinator): when an equipped item's character has no mapping
  // (a dangling characterId — the referenced character isn't in the import document, or
  // failed its own validation), the item falls back to the party stash. equipped/
  // equipSlot/equippedAction must ALL clear together — never a half-clear (unequipped but
  // still carrying a granted action), which would silently arm whoever claims the item
  // next in the new campaign with an attack nobody there chose.
  it('a dangling characterId falls back to the party stash fully unarmed: equipped, equipSlot, AND equippedAction all clear together', async () => {
    const doc = {
      campaign: { name: 'Dangling Owner Import', ruleSystem: '', dmControlsProgression: false, dmControlsTurns: false, requireDmTurnConfirmation: false, publicRecapSharingEnabled: true, catalogPrivacy: 'private', aiExternalContentPolicy: 'blocked', narrationLanguage: 'en', status: 'active' },
      // No characters array at all — characterId 9999 below has no mapping.
      inventory: [
        {
          id: 5010,
          ownerType: 'character',
          characterId: 9999,
          name: 'Orphaned Axe',
          qty: 1,
          equipped: true,
          equipSlot: 'main-hand',
          equippedAction: { name: 'Phantom Cleave', kind: 'melee', toHit: '+9', damage: '9d9+9 force', notes: '' },
        },
      ],
    };

    const res = await dmAgent.post('/api/v1/campaigns/import').send(doc);
    expect(res.status).toBe(201);

    const inv = await dmAgent.get(`/api/v1/campaigns/${res.body.id}/inventory`);
    const axe = inv.body.find((i: { name: string }) => i.name === 'Orphaned Axe');
    expect(axe).toBeDefined();
    expect(axe.ownerType).toBe('party');
    expect(axe.characterId).toBeNull();
    expect(axe.equipped).toBe(false);
    expect(axe.equipSlot).toBeNull();
    expect(axe.equippedAction).toBeNull();
  });
});

/**
 * Issue #725 — atomic staged import. A failure at ANY commit boundary must roll
 * the whole import back: no campaign row, no child rows, no audit row, no
 * orphaned attachment files, and no leftover staging directory. The old code
 * wrote DB rows in one transaction but then wrote files / added membership /
 * logged audit AFTER the commit with errors swallowed — so a membership or disk
 * failure could strand a fully-written campaign the importer couldn't even see
 * (no member row) and/or report success with missing maps.
 *
 * This suite injects a deterministic failure at the membership insert (now part
 * of the atomic transaction) and asserts the rollback is total, across both the
 * JSON import (no attachments) and the ZIP import (attachments staged + must be
 * cleaned up). It also confirms the happy path now leaves NO staging directory
 * behind (the publish step consumed it).
 */
describe('campaign import — atomic staged commit (issue #725)', () => {
  let ctx: TestAppContext;
  let dmAgent: ReturnType<typeof request.agent>;
  let dataDir: string;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    dataDir = ctx.dataDir;
    const server = ctx.app.getHttpServer();
    dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'atomic-dm', password: 'dm-password-1' });
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  /** Upload dir entries that exist for `campaignId` (or none when absent). */
  function campaignUploadDir(campaignId: number): string {
    return path.join(dataDir, 'uploads', String(campaignId));
  }

  /** The staging root every import parks bytes under before commit. */
  function stagingRoot(): string {
    return path.join(dataDir, 'uploads', '.staging');
  }

  /** Count campaign rows the DM can list (excludes trashed). */
  async function listCampaignIds(): Promise<number[]> {
    const res = await dmAgent.get('/api/v1/campaigns');
    const items = Array.isArray(res.body) ? res.body : res.body.items;
    return items.map((c: { id: number }) => c.id);
  }

  it('rolls back the entire import when the membership insert fails (JSON import, no attachments)', async () => {
    // A baseline campaign so the "no new campaign" assertion is meaningful.
    const baseline = await dmAgent.post('/api/v1/campaigns').send({ name: 'Baseline' });
    const idsBefore = await listCampaignIds();
    expect(idsBefore).toContain(baseline.body.id);

    // Inject a failure into the membership commit boundary: the import's
    // addCreatorAsDmTx (now called inside the import transaction) throws, which
    // must roll back every row the transaction inserted. Restored in finally.
    const members = ctx.app.get(MembersService);
    const real = members.addCreatorAsDmTx.bind(members);
    let threw = false;
    members.addCreatorAsDmTx = () => {
      threw = true;
      throw new Error('simulated membership failure at commit boundary');
    };
    try {
      const res = await dmAgent
        .post('/api/v1/campaigns/import')
        .send({ campaign: { name: 'Should Roll Back', description: 'must not persist' }, quests: [], npcs: [], locations: [] });
      // The injected throw surfaces as a 500 (Nest's default for an unhandled Error).
      expect(res.status).toBe(500);
      expect(threw).toBe(true);

      // No new campaign row: the id set is unchanged from before the import.
      const idsAfter = await listCampaignIds();
      expect(idsAfter.sort()).toEqual(idsBefore.sort());

      // No audit row for a rolled-back import (the audit insert shared the tx).
      // There's no campaign to fetch /audit for (the row never committed), so we
      // check indirectly: confirm the campaigns table itself gained no row named
      // "Should Roll Back" — a leaked audit row would imply a leaked campaign too.
      const all = await dmAgent.get('/api/v1/campaigns');
      const leaked = (all.body as { name: string }[]).find((c) => c.name === 'Should Roll Back');
      expect(leaked).toBeUndefined();
    } finally {
      members.addCreatorAsDmTx = real;
    }
  });

  it('stages attachments, and on a mid-commit failure leaves NO campaign rows, NO orphaned files, and NO staging dir', async () => {
    // Build a source campaign with a map, export it as a mdzip, so the import
    // has real attachment bytes to stage.
    const src = await dmAgent.post('/api/v1/campaigns').send({ name: 'Zip Source For Rollback' });
    const srcId = src.body.id;
    const mapUpload = await dmAgent
      .post(`/api/v1/campaigns/${srcId}/attachments`)
      .field('kind', 'map')
      .attach('file', TINY_PNG, { filename: 'overworld.png', contentType: 'image/png' });
    await dmAgent.patch(`/api/v1/campaigns/${srcId}`).send({ mapAttachmentId: mapUpload.body.id });

    const zipRes = await getBuffer(dmAgent, `/api/v1/campaigns/${srcId}/export?format=mdzip`);
    expect(zipRes.status).toBe(200);
    const zipBuffer = zipRes.body as Buffer;

    const idsBefore = await listCampaignIds();
    // Snapshot which campaign upload dirs exist before the import, so we can
    // prove no NEW dir was created (no orphaned files for a rolled-back campaign).
    const dirsBefore = new Set(
      fs.existsSync(path.join(dataDir, 'uploads'))
        ? fs.readdirSync(path.join(dataDir, 'uploads'))
        : [],
    );

    // Inject the membership failure again — this time with staged attachment
    // bytes in play. The rollback must clean up BOTH the DB rows AND the
    // staging directory.
    const members = ctx.app.get(MembersService);
    const real = members.addCreatorAsDmTx.bind(members);
    members.addCreatorAsDmTx = () => {
      throw new Error('simulated membership failure at commit boundary (zip)');
    };
    try {
      const res = await dmAgent
        .post('/api/v1/campaigns/import/archive')
        .attach('file', zipBuffer, { filename: 'export.zip', contentType: 'application/zip' });
      expect(res.status).toBe(500);

      // No new campaign row.
      const idsAfter = await listCampaignIds();
      expect(idsAfter.sort()).toEqual(idsBefore.sort());

      // No new campaign upload directory was created (the staged bytes were
      // cleaned up, never published, because the tx rolled back).
      const dirsAfter = new Set(
        fs.existsSync(path.join(dataDir, 'uploads'))
          ? fs.readdirSync(path.join(dataDir, 'uploads'))
          : [],
      );
      const newDirs = [...dirsAfter].filter((d) => !dirsBefore.has(d));
      // The only acceptable "new" dir is the staging root itself; it must be EMPTY
      // (cleanup removed the nonce subdir).
      for (const d of newDirs) {
        if (d === '.staging') {
          const entries = fs.existsSync(stagingRoot()) ? fs.readdirSync(stagingRoot()) : [];
          expect(entries.length).toBe(0);
        } else {
          // No new <campaignId> upload dir — that would mean files were published
          // for a campaign whose rows just rolled back.
          expect(Number.isInteger(Number(d))).toBe(false);
        }
      }

      // The staging directory itself should be empty (every nonce subdir removed).
      if (fs.existsSync(stagingRoot())) {
        expect(fs.readdirSync(stagingRoot()).length).toBe(0);
      }
    } finally {
      members.addCreatorAsDmTx = real;
    }

    // Sanity: the source campaign's own upload dir is untouched by the failed import.
    expect(fs.existsSync(campaignUploadDir(srcId))).toBe(true);
  });

  it('on a SUCCESSFUL zip import, publishes staged files and leaves NO staging directory behind', async () => {
    const src = await dmAgent.post('/api/v1/campaigns').send({ name: 'Zip Source For Success' });
    const srcId = src.body.id;
    const mapUpload = await dmAgent
      .post(`/api/v1/campaigns/${srcId}/attachments`)
      .field('kind', 'map')
      .attach('file', TINY_PNG, { filename: 'overworld.png', contentType: 'image/png' });
    await dmAgent.patch(`/api/v1/campaigns/${srcId}`).send({ mapAttachmentId: mapUpload.body.id });

    const zipRes = await getBuffer(dmAgent, `/api/v1/campaigns/${srcId}/export?format=mdzip`);
    const zipBuffer = zipRes.body as Buffer;

    const importRes = await dmAgent
      .post('/api/v1/campaigns/import/archive')
      .attach('file', zipBuffer, { filename: 'export.zip', contentType: 'application/zip' });
    expect(importRes.status).toBe(201);
    const imported = importRes.body;
    expect(imported.id).not.toBe(srcId);

    // The map file was published (staged -> renamed into the campaign's uploads dir).
    const mapFile = await getBuffer(dmAgent, `/api/v1/attachments/${imported.mapAttachmentId}/file`);
    expect(mapFile.status).toBe(200);
    expect(Buffer.compare(mapFile.body as Buffer, TINY_PNG)).toBe(0);

    // The staging directory is empty / gone after a successful publish — every
    // staged file was renamed away (consumed), then the dir was swept.
    if (fs.existsSync(stagingRoot())) {
      expect(fs.readdirSync(stagingRoot()).length).toBe(0);
    }
  });
});

/**
 * Issue #1667 half B — a character's structured `conditionInstances` (the field
 * #1047 added; #1641 stores exhaustion as ConditionInstance.stacks) is played state
 * that the export allowlist and the importer must agree on, the same way `conditions`
 * already does. Before this fix `PLAYED_STATE_FIELDS.character` never listed
 * `conditionInstances` — an exhaustive allowlist, so the field could not leave the
 * install under ANY policy, including this suite's default full backup — and the
 * importer's character insert never read it back even if it had.
 *
 * `conditionInstances` has no public write endpoint on the Character API (only
 * `POST /characters/:id/conditions` writes bare names), so this seeds it directly on
 * the row via the same single-writer helper (`common/conditions.ts`) every sanctioned
 * writer uses — never via a raw `.set({ conditionInstances: ... })`, which is exactly
 * the half-write that helper exists to prevent.
 *
 * Half A (combatant mid-combat `conditionInstances` on import) is DELIBERATELY
 * EXCLUDED from this fix — it depends on a product decision the maintainer has not
 * made (whether import should restore mid-combat state at all; see issue #1667). The
 * second `it` below pins that boundary: a combatant's structured instance metadata
 * (its `source`, `isConcentration`) does NOT survive import today, only the bare
 * legacy name does — proving half A stayed exactly as broken as before, on purpose.
 */
describe('campaign import — character conditionInstances round-trip (issue #1667 half B)', () => {
  let ctx: TestAppContext;
  let dmAgent: ReturnType<typeof request.agent>;
  let db: DrizzleDb;
  let campaignId: number;
  let characterId: number;
  let combatantId: number;
  let exportDoc: Record<string, unknown>;

  const exhaustion: ConditionInstance = {
    id: 'exhaustion_1',
    name: 'Exhausted',
    ruleEntryId: null,
    source: 'Three days without rest',
    sourceCombatantId: null,
    durationRounds: null,
    roundsRemaining: null,
    timing: 'none',
    saveTiming: 'none',
    saveDc: null,
    saveAbility: null,
    isConcentration: false,
    stacks: 3,
    notes: 'Desert crossing',
    custom: false,
  };

  const concentrating: ConditionInstance = {
    id: 'concentration_1',
    name: 'Concentrating',
    ruleEntryId: null,
    source: 'Bless',
    sourceCombatantId: null,
    durationRounds: 10,
    roundsRemaining: 7,
    timing: 'end-of-turn',
    saveTiming: 'none',
    saveDc: null,
    saveAbility: null,
    isConcentration: true,
    stacks: 1,
    notes: '',
    custom: false,
  };

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    db = ctx.app.get(DB);
    const server = ctx.app.getHttpServer();

    dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'i1667-dm', password: 'dm-password-1' });

    const campRes = await dmAgent.post('/api/v1/campaigns').send({ name: 'Exhausted Party' });
    campaignId = campRes.body.id;

    const charRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/characters`).send({ name: 'Wanderer', className: 'Ranger', level: 5 });
    characterId = charRes.body.id;
    // Seed exhaustion at stacks:3 directly on the row, via the one sanctioned writer
    // for the character condition columns (common/conditions.ts) — writes BOTH
    // `conditions` and `conditionInstances` together so the pair stays consistent,
    // same invariant #1668's scanner enforces for every other writer.
    await db.update(charactersTable).set(sheetConditionWriteSetFromInstances([exhaustion])).where(eq(charactersTable.id, characterId));

    const encRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Ambush' });
    const combatantRes = await dmAgent.post(`/api/v1/encounters/${encRes.body.id}/combatants`).send({ kind: 'monster', name: 'Blessed Cleric', hpMax: 20 });
    combatantId = combatantRes.body.id;
    await dmAgent
      .patch(`/api/v1/encounters/${encRes.body.id}/combatants/${combatantId}`)
      .send({ conditionInstances: [concentrating] });

    // Default profile = full backup: played state (and everything else) travels
    // unconditionally, no opt-in flags needed.
    const exportRes = await dmAgent.get(`/api/v1/campaigns/${campaignId}/export?format=json`);
    exportDoc = exportRes.body;
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  it('the export payload carries the character’s structured conditionInstances, not just the bare name', () => {
    const exportedChar = (exportDoc.characters as Array<{ id: number; conditions: string[]; conditionInstances?: unknown }>).find(
      (c) => c.id === characterId,
    );
    expect(exportedChar).toBeDefined();
    expect(exportedChar!.conditions).toEqual(['Exhausted']);
    expect(Array.isArray(exportedChar!.conditionInstances)).toBe(true);
    const instances = exportedChar!.conditionInstances as ConditionInstance[];
    expect(instances).toHaveLength(1);
    expect(instances[0]).toMatchObject({ name: 'Exhausted', stacks: 3, source: 'Three days without rest', notes: 'Desert crossing' });
  });

  it('a character with exhaustion at level 3 survives export -> import with stacks intact', async () => {
    const res = await dmAgent.post('/api/v1/campaigns/import').send(exportDoc);
    expect(res.status).toBe(201);
    const imported = res.body;
    expect(imported.id).not.toBe(campaignId);

    const chars = await dmAgent.get(`/api/v1/campaigns/${imported.id}/characters`);
    const importedChar = chars.body.find((c: { name: string }) => c.name === 'Wanderer');
    expect(importedChar).toBeDefined();
    expect(importedChar.id).not.toBe(characterId);
    // The public Character API only ever exposed the bare legacy name — that part
    // already round-tripped before this fix.
    expect(importedChar.conditions).toEqual(['Exhausted']);

    // conditionInstances has no public read endpoint (see the module doc comment
    // above), so the structured data is verified directly on the row: this is the
    // part #1667 half B fixes — before it, the importer never wrote this column at
    // all, so it would have been NULL here regardless of what the export carried.
    const [importedRow] = await db.select().from(charactersTable).where(eq(charactersTable.id, importedChar.id));
    expect(importedRow).toBeDefined();
    const importedInstances = JSON.parse(importedRow!.conditionInstances ?? '[]') as ConditionInstance[];
    expect(importedInstances).toHaveLength(1);
    expect(importedInstances[0]).toMatchObject({
      name: 'Exhausted',
      stacks: 3,
      source: 'Three days without rest',
      notes: 'Desert crossing',
      isConcentration: false,
      custom: false,
    });
  });

  it('reconciles hand-edited character condition columns through sheet helpers before import', async () => {
    const doc = structuredClone(exportDoc) as Record<string, unknown>;
    const exportedChar = (doc.characters as Array<Record<string, unknown>>).find((c) => c.id === characterId);
    expect(exportedChar).toBeDefined();
    exportedChar!.conditions = ['Exhausted'];
    exportedChar!.conditionInstances = [
      {
        ...exhaustion,
        durationRounds: 8,
        roundsRemaining: 4,
        timing: 'end-of-turn',
        saveTiming: 'end-of-turn',
        saveDc: 14,
        saveAbility: 'CON',
        sourceCombatantId: combatantId,
      },
      concentrating,
    ];

    const res = await dmAgent.post('/api/v1/campaigns/import').send(doc);
    expect(res.status).toBe(201);
    const imported = res.body;
    const chars = await dmAgent.get(`/api/v1/campaigns/${imported.id}/characters`);
    const importedChar = chars.body.find((c: { name: string }) => c.name === 'Wanderer');
    expect(importedChar.conditions).toEqual(['Exhausted']);

    const [importedRow] = await db.select().from(charactersTable).where(eq(charactersTable.id, importedChar.id));
    expect(importedRow).toBeDefined();
    expect(JSON.parse(importedRow!.conditions)).toEqual(['Exhausted']);
    const importedInstances = JSON.parse(importedRow!.conditionInstances ?? '[]') as ConditionInstance[];
    expect(importedInstances).toHaveLength(1);
    expect(importedInstances[0]).toMatchObject({
      name: 'Exhausted',
      stacks: 3,
      durationRounds: null,
      roundsRemaining: null,
      timing: 'none',
      saveTiming: 'none',
      saveDc: null,
      saveAbility: null,
      sourceCombatantId: null,
    });
  });

  it('pins the boundary: a combatant’s structured conditionInstances do NOT survive import (half A, deliberately excluded)', async () => {
    const res = await dmAgent.post('/api/v1/campaigns/import').send(exportDoc);
    expect(res.status).toBe(201);
    const imported = res.body;

    const encs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/encounters`);
    const encDetail = await dmAgent.get(`/api/v1/encounters/${encs.body[0].id}`);
    const importedCombatant = encDetail.body.combatants.find((c: { name: string }) => c.name === 'Blessed Cleric');
    expect(importedCombatant).toBeDefined();
    expect(importedCombatant.id).not.toBe(combatantId);

    // The bare name survived (combatant.conditions was already imported pre-#1667).
    expect(importedCombatant.conditions).toEqual(['Concentrating']);
    // But the structured metadata — source, isConcentration, the 7-round countdown —
    // did NOT: the importer still never reads combatant conditionInstances back, so
    // the read path derives a bare legacy instance from the name alone instead of
    // restoring the one the export actually carried. This is issue #1667 half A,
    // deliberately left unfixed pending the maintainer's mid-combat-restore decision.
    expect(importedCombatant.conditionInstances).toHaveLength(1);
    expect(importedCombatant.conditionInstances[0]).toMatchObject({ name: 'Concentrating' });
    expect(importedCombatant.conditionInstances[0].isConcentration).toBe(false);
    expect(importedCombatant.conditionInstances[0].source).toBeNull();
    expect(importedCombatant.conditionInstances[0].id).not.toBe(concentrating.id);
  });
});

/**
 * Issue #1548 — campaign export/import stays scoped to the campaign, not
 * install-level scheduling/venue/room resources (maintainer ruling). #588 added
 * organized-play decoration (series/venue/room/assignedDm/capacity/event+season
 * keys/ics identity/occurrence lineage) to scheduled sessions, and it flowed
 * into `SchedulingService.listForExport` even though `importCampaign` never
 * restored it — an export that looked like a backup of the organized-play
 * scheduling when it silently flattened on restore. Pins the omission the same
 * way `cancelledBy: null` / `sessionId: null` are already pinned above: a
 * deliberate, asserted boundary, not an accident.
 */
describe('campaign export/import — organized-play decoration is dropped, not carried (issue #1548)', () => {
  let ctx: TestAppContext;
  let dmAgent: ReturnType<typeof request.agent>;
  const dropped = [
    'seriesId',
    'venueId',
    'roomId',
    'assignedDmUserId',
    'capacity',
    'eventId',
    'seasonId',
    'icsUid',
    'icsSequence',
    'originalScheduledAt',
    'occurrenceIndex',
  ] as const;

  beforeAll(async () => {
    process.env.LEGACY_FEATURES_ENABLED = '1';
    ctx = await createTestAppNoDevAuth();
    const server = ctx.app.getHttpServer();
    dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'op-export-dm', password: 'op-export-pw-1' });
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  it('an organized-play series (venue, room, assigned DM, capacity, event/season keys) exports as plain one-offs with no organized-play fields, and re-imports cleanly with no dangling references', async () => {
    const campaign = await dmAgent.post('/api/v1/campaigns').send({ name: 'Organized Play Export Source' });
    const srcId = campaign.body.id;

    const venue = await dmAgent
      .post('/api/v1/organized-play/venues')
      .send({ name: 'The Export Test Tavern', timezone: 'America/New_York', address: '1 Portable St' });
    expect(venue.status).toBe(201);
    const room = await dmAgent.post(`/api/v1/organized-play/venues/${venue.body.id}/rooms`).send({ name: 'Back Room', capacity: 6 });
    expect(room.status).toBe(201);

    const series = await dmAgent
      .post(`/api/v1/campaigns/${srcId}/series`)
      .send({
        title: 'Organized Play Night',
        timezone: 'America/New_York',
        startDate: '2099-01-06',
        startTime: '19:00',
        durationMinutes: 180,
        freq: 'weekly',
        interval: 1,
        count: 3,
        roomId: room.body.id,
        assignedDmUserId: 'op-export-dm',
        capacity: 6,
        eventId: 'AL-EXPORT',
        seasonId: 'S1',
      });
    expect(series.status).toBe(201);
    expect(series.body.occurrences).toHaveLength(3);
    const firstId = series.body.occurrences[0].id;

    // Sanity: every occurrence really does carry the organized-play decoration
    // BEFORE export, so the export-time absence below is meaningful — not just
    // "it was never there".
    for (const occ of series.body.occurrences) {
      expect(occ.seriesId).toBe(series.body.id);
      expect(occ.venueId).toBe(venue.body.id);
      expect(occ.roomId).toBe(room.body.id);
      expect(occ.assignedDmUserId).toBe('op-export-dm');
      expect(occ.capacity).toBe(6);
      expect(occ.eventId).toBe('AL-EXPORT');
      expect(occ.seasonId).toBe('S1');
      expect(occ.icsUid).toBeTruthy();
      expect(occ.originalScheduledAt).toBeTruthy();
    }

    // Reschedule the first occurrence (bumps icsSequence, exercises the
    // exception-lineage fields) and cancel the second, so the export carries a
    // non-trivial organized-play history, not just freshly-materialized rows.
    // A series occurrence can only be moved through the dedicated reschedule
    // endpoint (the legacy PATCH /schedule/:id 400s on a move — it has no
    // conflict probe or ledger entry, see organized-play.e2e-spec.ts).
    const reschedule = await dmAgent
      .post(`/api/v1/organized-play/occurrences/${firstId}/reschedule`)
      .send({ localStart: '2099-01-06T20:00', reason: 'venue conflict', force: true });
    expect(reschedule.status).toBe(201);
    expect(reschedule.body.occurrence.icsSequence).toBeGreaterThan(0);
    const cancel = await dmAgent.delete(`/api/v1/schedule/${series.body.occurrences[1].id}`).send({ reason: 'Table fell through' });
    expect(cancel.status).toBe(200);

    const exportRes = await dmAgent.get(`/api/v1/campaigns/${srcId}/export`);
    expect(exportRes.status).toBe(200);
    const exportDoc = exportRes.body as { scheduledSessions: Array<Record<string, unknown>>; campaign: Record<string, unknown> } & Record<
      string,
      unknown
    >;
    expect(Array.isArray(exportDoc.scheduledSessions)).toBe(true);
    const exported = exportDoc.scheduledSessions.filter((s) => s.title === 'Organized Play Night' || s.status === 'cancelled');
    expect(exported.length).toBeGreaterThanOrEqual(3);

    // The pinned omission: none of the organized-play/scheduling decoration
    // fields survive into the export document, on ANY exported row — cancelled,
    // rescheduled, or untouched.
    for (const row of exportDoc.scheduledSessions) {
      for (const field of dropped) {
        expect(row).not.toHaveProperty(field);
      }
      // The legacy fields import DOES restore are still there — this is a
      // narrowing, not a wholesale drop of the collection.
      expect(row).toHaveProperty('scheduledAt');
      expect(row).toHaveProperty('title');
      expect(row).toHaveProperty('status');
      expect(row).toHaveProperty('cancelledBy'); // still exported; import nulls it out itself
    }

    // Re-import: every occurrence lands as a plain one-off, no dangling
    // series/venue/room references (there is nothing left to point at one).
    const importRes = await dmAgent.post('/api/v1/campaigns/import').send(exportDoc);
    expect(importRes.status).toBe(201);
    const importedId = importRes.body.id;

    const importedSchedule = await dmAgent.get(`/api/v1/campaigns/${importedId}/schedule`);
    expect(importedSchedule.status).toBe(200);
    expect(importedSchedule.body.length).toBeGreaterThanOrEqual(3);
    for (const row of importedSchedule.body) {
      expect(row.seriesId).toBeNull();
      expect(row.venueId).toBeNull();
      expect(row.roomId).toBeNull();
      expect(row.assignedDmUserId).toBe('');
      expect(row.capacity).toBe(0);
      expect(row.eventId).toBe('');
      expect(row.seasonId).toBe('');
      expect(row.occurrenceIndex).toBe(0);
    }
    // The cancelled occurrence's lifecycle status still round-trips (issue #504's
    // rule, unaffected by #1548 — only the organized-play decoration is dropped).
    const importedCancelled = importedSchedule.body.find((s: { status: string }) => s.status === 'cancelled');
    expect(importedCancelled).toBeDefined();
    expect(importedCancelled.cancellationReason).toBe('Table fell through');

    // The source install's venue/room/series are untouched by the import — they
    // are install-level resources this campaign's import never reaches at all.
    const sourceSeriesStillThere = await dmAgent.get(`/api/v1/campaigns/${srcId}/series/${series.body.id}`);
    expect(sourceSeriesStillThere.status).toBe(200);
  });

  it('importing a pre-#588 export (no organized-play fields at all) still works unchanged', async () => {
    // A hand-built document in the SHAPE a pre-#588 export produced — no
    // seriesId/venueId/etc. keys present at all, not even as null. Import must
    // not choke on their absence, since it never read them even before #1548.
    const legacyDoc = {
      campaign: { name: 'Legacy Pre-588 Import' },
      scheduledSessions: [
        {
          id: 999001,
          campaignId: 1,
          scheduledAt: '2030-05-01T19:00:00.000Z',
          durationMinutes: 240,
          title: 'Legacy Night',
          location: "Sam's place",
          notes: 'bring snacks',
          status: 'scheduled',
          cancelledAt: null,
          cancelledBy: null,
          cancellationReason: '',
          sessionId: null,
          rsvps: [],
        },
      ],
    };

    const res = await dmAgent.post('/api/v1/campaigns/import').send(legacyDoc);
    expect(res.status).toBe(201);
    const imported = await dmAgent.get(`/api/v1/campaigns/${res.body.id}/schedule`);
    expect(imported.status).toBe(200);
    expect(imported.body).toHaveLength(1);
    expect(imported.body[0]).toMatchObject({ title: 'Legacy Night', location: "Sam's place", seriesId: null, venueId: null });
  });
});

/**
 * Issue #1521 — an imported scheduled_sessions row whose `scheduledAt` SQLite's
 * `julianday()` cannot parse used to be written verbatim and then satisfy
 * NEITHER the Upcoming projection (`scheduleNotEnded`) NOR the Past projection
 * (`scheduleEnded`), vanishing from every list a DM uses. The import boundary
 * now validates + normalizes `scheduledAt`: a parseable value is normalized to
 * canonical ISO UTC (matching every other write path), and an unparseable one is
 * rejected with a 400 that names the offending row, so a bad value is surfaced
 * instead of silently inserted.
 */
describe('campaign import — scheduledAt validation at the boundary (issue #1521)', () => {
  let ctx: TestAppContext;
  let dmAgent: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    dmAgent = request.agent(ctx.app.getHttpServer());
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'sched-import-dm', password: 'dm-password-1' });
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  it('rejects an unparseable scheduledAt with a 400 that names the offending row', async () => {
    const doc = {
      campaign: { name: 'Bad Schedule Import' },
      scheduledSessions: [
        {
          id: 1,
          scheduledAt: '2030-05-01T19:00:00.000Z',
          durationMinutes: 240,
          title: 'Good night',
          status: 'scheduled',
          rsvps: [],
        },
        {
          id: 2,
          scheduledAt: 'not-a-date',
          durationMinutes: 240,
          title: 'Corrupt night',
          status: 'scheduled',
          rsvps: [],
        },
      ],
    };
    const res = await dmAgent.post('/api/v1/campaigns/import').send(doc);
    expect(res.status).toBe(400);
    // The error names the offending row (1-based position + title) and the field.
    expect(res.body.message).toMatch(/scheduled session #2/);
    expect(res.body.message).toMatch(/Corrupt night/);
    expect(res.body.message).toMatch(/scheduledAt/);
    expect(res.body.message).toMatch(/not-a-date/);
  });

  it('rejects an empty-string scheduledAt the same way (a value julianday() NULLs)', async () => {
    const doc = {
      campaign: { name: 'Empty Schedule Import' },
      scheduledSessions: [
        { id: 1, scheduledAt: '', title: 'No timestamp', status: 'scheduled', rsvps: [] },
      ],
    };
    const res = await dmAgent.post('/api/v1/campaigns/import').send(doc);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/scheduled session #1/);
    expect(res.body.message).toMatch(/No timestamp/);
  });

  it('rejects locale-formatted and zone-less values Date.parse() would silently accept', async () => {
    // `Date.parse` accepts these, but they are exactly the malformed shapes the
    // boundary must reject: a locale form is ambiguous, and a zone-less value
    // would otherwise be read in the SERVER's local timezone (so the same archive
    // imports to different UTC instants on hosts with different TZ settings).
    // Each must produce a 400 naming the row, not a silent normalize-and-insert.
    for (const bad of [
      '05/01/2030 7:00 PM', // locale form
      'May 1, 2030 7:00 PM', // locale form
      '2030-05-01', // date only
      '2030-05-01T19:00:00', // zone-less — local-TZ dependent
    ]) {
      const res = await dmAgent.post('/api/v1/campaigns/import').send({
        campaign: { name: `Bad TZ Import ${bad}` },
        scheduledSessions: [
          { id: 1, scheduledAt: bad, title: 'Ambiguous night', status: 'scheduled', rsvps: [] },
        ],
      });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/scheduled session #1/);
      expect(res.body.message).toMatch(/offset-bearing ISO-8601/);
    }
  });

  it('rejects impossible calendar dates Date would silently roll over to another day', async () => {
    // V8's Date accepts these and new Date(...).toISOString() quietly moves them
    // to a different day (Feb 30 -> Mar 2, April 31 -> May 1, hour 24 -> next day).
    // The boundary must reject them so an untrusted archive can't import to a
    // CHANGED scheduled date; each yields a 400 naming the row.
    for (const bad of [
      '2030-02-30T19:00:00.000Z', // Feb 30 (no such day)
      '2030-04-31T19:00:00.000Z', // April 31 (April has 30 days)
      '2030-05-01T24:00:00.000Z', // hour 24 -> rolls to May 2
    ]) {
      const res = await dmAgent.post('/api/v1/campaigns/import').send({
        campaign: { name: `Impossible Date Import ${bad}` },
        scheduledSessions: [
          { id: 1, scheduledAt: bad, title: 'Impossible night', status: 'scheduled', rsvps: [] },
        ],
      });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/scheduled session #1/);
      expect(res.body.message).toMatch(/Impossible night/);
    }
  });

  it('normalizes a parseable non-canonical scheduledAt to ISO UTC and keeps the row visible', async () => {
    const doc = {
      campaign: { name: 'Offset Schedule Import' },
      scheduledSessions: [
        {
          id: 1,
          // A +02:00 offset is valid ISO-8601 but not the canonical .000Z SQLite
          // receives from every other write path. Import must normalize it rather
          // than store it verbatim (the create path does the same).
          scheduledAt: '2030-05-01T21:00:00+02:00',
          durationMinutes: 240,
          title: 'Offset night',
          status: 'scheduled',
          rsvps: [],
        },
      ],
    };
    const res = await dmAgent.post('/api/v1/campaigns/import').send(doc);
    expect(res.status).toBe(201);
    const schedule = await dmAgent.get(`/api/v1/campaigns/${res.body.id}/schedule`);
    expect(schedule.body).toHaveLength(1);
    expect(schedule.body[0].scheduledAt).toBe('2030-05-01T19:00:00.000Z');
    // Future-dated + canonical → reaches Upcoming. It has not vanished.
    const upcoming = await dmAgent.get(`/api/v1/campaigns/${res.body.id}/schedule/upcoming`);
    expect(upcoming.body.map((s: { title: string }) => s.title)).toEqual(['Offset night']);
    // ...and is NOT duplicated into Past (the strict complement still holds).
    const past = await dmAgent.get(`/api/v1/campaigns/${res.body.id}/schedule/past`);
    expect(past.body.items.map((s: { title: string }) => s.title)).not.toContain('Offset night');
  });
});

/**
 * Issue #1910 review (Codex finding, confirmed) — adding `speed` to Character/Combatant
 * without updating campaigns.service.ts's explicit import-side reconstruction meant a
 * campaign exported with a non-default speed silently lost it on re-import, falling back
 * to the adapter default. The export side already carries it for free (CharactersService
 * .listForExport / EncountersService.getWithCombatantsOrThrow both spread the full domain
 * object), so this pins the round-trip on the (previously missing) import side for both
 * the character's own `speed` and the combatant's add-time snapshot.
 */
describe('campaign import — character/combatant speed round-trip (issue #1910)', () => {
  let ctx: TestAppContext;
  let dmAgent: ReturnType<typeof request.agent>;
  let campaignId: number;
  let characterId: number;
  let exportDoc: Record<string, unknown>;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const server = ctx.app.getHttpServer();
    dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'i1910-dm', password: 'dm-password-1' });

    const campRes = await dmAgent.post('/api/v1/campaigns').send({ name: 'Speedy Party' });
    campaignId = campRes.body.id;

    const charRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/characters`).send({
      name: 'Dashing Dwarf',
      className: 'Fighter',
      level: 3,
      hpMax: 20,
      status: 'active',
      speed: 25,
    });
    characterId = charRes.body.id;
    expect(charRes.body.speed).toBe(25);

    // The real party auto-add path (not a hand-stamped combatant) — proves the
    // encounter-creation snapshot fix is what's actually under test here too.
    const encRes = await dmAgent.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Skirmish' });
    expect(encRes.body.combatants).toHaveLength(1);
    expect(encRes.body.combatants[0].speed).toBe(25);

    const exportRes = await dmAgent.get(`/api/v1/campaigns/${campaignId}/export?format=json`);
    exportDoc = exportRes.body;
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  it('the export payload carries both the character speed and the combatant snapshot', () => {
    const exportedChar = (exportDoc.characters as Array<{ id: number; speed: number | null }>).find(
      (c) => c.id === characterId,
    );
    expect(exportedChar?.speed).toBe(25);
    const exportedEncounters = exportDoc.encounters as Array<{ combatants: Array<{ speed: number | null }> }>;
    expect(exportedEncounters).toHaveLength(1);
    expect(exportedEncounters[0].combatants[0].speed).toBe(25);
  });

  it('a character and its combatant snapshot survive export -> import with speed intact', async () => {
    const res = await dmAgent.post('/api/v1/campaigns/import').send(exportDoc);
    expect(res.status).toBe(201);
    const imported = res.body;
    expect(imported.id).not.toBe(campaignId);

    const chars = await dmAgent.get(`/api/v1/campaigns/${imported.id}/characters`);
    const importedChar = chars.body.find((c: { name: string }) => c.name === 'Dashing Dwarf');
    expect(importedChar).toBeDefined();
    expect(importedChar.speed).toBe(25);

    const encs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/encounters`);
    expect(encs.body).toHaveLength(1);
    const encDetail = await dmAgent.get(`/api/v1/encounters/${encs.body[0].id}`);
    const importedCombatant = encDetail.body.combatants.find((c: { kind: string }) => c.kind === 'character');
    expect(importedCombatant).toBeDefined();
    expect(importedCombatant.speed).toBe(25);
  });

  // Devin review on PR #1980 (commit c3ea4545): the FIRST version of
  // `nonNegativeIntOrNull` clamped an out-of-range value to 0 via Math.max(0, n) —
  // colliding with this PR's own design, where 0 is a REAL value (a homebrew
  // immobilized PC) and null means "unset" (falls through to the adapter default).
  // A corrupted/hand-edited export with a negative speed must land on null, not on a
  // silently-immobilized PC. Mutates a deep clone of the real exportDoc (not a
  // hand-crafted minimal doc) so both the character and its combatant snapshot go
  // through the exact same import mappers as the round-trip test above.
  it('a corrupted export with a negative speed imports as null (unset), never as a clamped 0', async () => {
    const corrupted = JSON.parse(JSON.stringify(exportDoc)) as Record<string, unknown>;
    (corrupted.characters as Array<{ id: number; speed: number | null }>).find(
      (c) => c.id === characterId,
    )!.speed = -5;
    (corrupted.encounters as Array<{ combatants: Array<{ speed: number | null }> }>)[0].combatants[0].speed = -5;

    const res = await dmAgent.post('/api/v1/campaigns/import').send(corrupted);
    expect(res.status).toBe(201);
    const imported = res.body;

    const chars = await dmAgent.get(`/api/v1/campaigns/${imported.id}/characters`);
    const importedChar = chars.body.find((c: { name: string }) => c.name === 'Dashing Dwarf');
    expect(importedChar.speed).toBeNull();

    const encs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/encounters`);
    const encDetail = await dmAgent.get(`/api/v1/encounters/${encs.body[0].id}`);
    const importedCombatant = encDetail.body.combatants.find((c: { kind: string }) => c.kind === 'character');
    expect(importedCombatant.speed).toBeNull();
  });

  // Codex review on PR #1980 (commit c3ea4545): the full-backup round-trip test above
  // does NOT exercise PUBLISHABLE_FIELDS (export-profiles.ts) — only `backup` skips
  // allowlist projection entirely. `handoff`/`publish` project every character and
  // combatant row through an explicit field allowlist, which omitted `speed` (and the
  // combatant snapshot) even though it carries `ac`/`eac`/`kac`, so a projected export
  // silently stripped it before the doc ever reached the import mapper this PR fixed
  // above — a different bug at a different layer, not caught by the full-backup test.
  it('speed survives a PROJECTED (handoff profile) export -> import round-trip, not just a full backup', async () => {
    const projected = await dmAgent.get(`/api/v1/campaigns/${campaignId}/export?format=json&profile=handoff`);
    expect(projected.status).toBe(200);
    const exportedChar = (projected.body.characters as Array<{ id: number; speed: number | null }>).find(
      (c) => c.id === characterId,
    );
    expect(exportedChar?.speed).toBe(25);
    const exportedEncounters = projected.body.encounters as Array<{ combatants: Array<{ speed: number | null }> }>;
    expect(exportedEncounters[0].combatants[0].speed).toBe(25);

    const res = await dmAgent.post('/api/v1/campaigns/import').send(projected.body);
    expect(res.status).toBe(201);
    const imported = res.body;

    const chars = await dmAgent.get(`/api/v1/campaigns/${imported.id}/characters`);
    const importedChar = chars.body.find((c: { name: string }) => c.name === 'Dashing Dwarf');
    expect(importedChar.speed).toBe(25);

    const encs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/encounters`);
    const encDetail = await dmAgent.get(`/api/v1/encounters/${encs.body[0].id}`);
    const importedCombatant = encDetail.body.combatants.find((c: { kind: string }) => c.kind === 'character');
    expect(importedCombatant.speed).toBe(25);
  });
});

/**
 * Issue #1925 review (Devin): monsterHpDisplay was carried on neither the export
 * field allowlist nor the import encounter insert, so a DM's deliberate 'exact'/
 * 'hidden' choice for a fight silently reset to the coarse-band default on every
 * export -> import round trip. Same shape as the #1910 speed bug above (a field
 * present on the create/PATCH path but missing from its export/import twins) —
 * modeled on that describe block, including the projected-export coverage that
 * caught the analogous PUBLISHABLE_FIELDS omission there.
 */
describe('campaign import — monsterHpDisplay round-trip (issue #1925)', () => {
  let ctx: TestAppContext;
  let dmAgent: ReturnType<typeof request.agent>;
  let campaignId: number;
  let exportDoc: Record<string, unknown>;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const server = ctx.app.getHttpServer();
    dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'i1925-dm', password: 'dm-password-1' });

    const campRes = await dmAgent.post('/api/v1/campaigns').send({ name: 'HP Dial Campaign' });
    campaignId = campRes.body.id;

    const exactEnc = await dmAgent.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Tactical showdown' });
    await dmAgent.patch(`/api/v1/encounters/${exactEnc.body.id}`).send({ monsterHpDisplay: 'exact' });

    const hiddenModeEnc = await dmAgent.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Gritty narrative fight' });
    await dmAgent.patch(`/api/v1/encounters/${hiddenModeEnc.body.id}`).send({ monsterHpDisplay: 'hidden' });

    const exportRes = await dmAgent.get(`/api/v1/campaigns/${campaignId}/export?format=json`);
    exportDoc = exportRes.body;
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  it("the export payload carries each encounter's monsterHpDisplay", () => {
    const exportedEncounters = exportDoc.encounters as Array<{ name: string; monsterHpDisplay: string }>;
    expect(exportedEncounters.find((e) => e.name === 'Tactical showdown')?.monsterHpDisplay).toBe('exact');
    expect(exportedEncounters.find((e) => e.name === 'Gritty narrative fight')?.monsterHpDisplay).toBe('hidden');
  });

  it("an 'exact' and a 'hidden' encounter each keep their mode through a full-backup export -> import round trip", async () => {
    const res = await dmAgent.post('/api/v1/campaigns/import').send(exportDoc);
    expect(res.status).toBe(201);
    const imported = res.body;
    expect(imported.id).not.toBe(campaignId);

    const encs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/encounters`);
    const importedExact = encs.body.find((e: { name: string }) => e.name === 'Tactical showdown');
    const importedHiddenMode = encs.body.find((e: { name: string }) => e.name === 'Gritty narrative fight');
    expect(importedExact).toBeDefined();
    expect(importedHiddenMode).toBeDefined();
    expect(importedExact.monsterHpDisplay).toBe('exact');
    expect(importedHiddenMode.monsterHpDisplay).toBe('hidden');
  });

  it("monsterHpDisplay survives a PROJECTED (handoff profile) export -> import round-trip, not just a full backup", async () => {
    const projected = await dmAgent.get(`/api/v1/campaigns/${campaignId}/export?format=json&profile=handoff`);
    expect(projected.status).toBe(200);
    const exportedEncounters = projected.body.encounters as Array<{ name: string; monsterHpDisplay: string }>;
    expect(exportedEncounters.find((e) => e.name === 'Tactical showdown')?.monsterHpDisplay).toBe('exact');
    expect(exportedEncounters.find((e) => e.name === 'Gritty narrative fight')?.monsterHpDisplay).toBe('hidden');

    const res = await dmAgent.post('/api/v1/campaigns/import').send(projected.body);
    expect(res.status).toBe(201);
    const imported = res.body;

    const encs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/encounters`);
    const importedExact = encs.body.find((e: { name: string }) => e.name === 'Tactical showdown');
    const importedHiddenMode = encs.body.find((e: { name: string }) => e.name === 'Gritty narrative fight');
    expect(importedExact.monsterHpDisplay).toBe('exact');
    expect(importedHiddenMode.monsterHpDisplay).toBe('hidden');
  });

  // An import document is untrusted input (issue #1925 review): a missing or malformed
  // monsterHpDisplay must fall back to 'band' — the safe direction, since it reveals
  // LESS than trusting a possibly-forged value would, and never writes a mode a later
  // read wouldn't recognize. Mutates a deep clone of the real exportDoc so it goes
  // through the exact same import mapper as the round-trip test above.
  it("a corrupted export with an unrecognized monsterHpDisplay imports as 'band', never the forged value", async () => {
    const corrupted = JSON.parse(JSON.stringify(exportDoc)) as Record<string, unknown>;
    const corruptedEncounters = corrupted.encounters as Array<{ name: string; monsterHpDisplay: unknown }>;
    corruptedEncounters.find((e) => e.name === 'Tactical showdown')!.monsterHpDisplay = 'omniscient';
    corruptedEncounters.find((e) => e.name === 'Gritty narrative fight')!.monsterHpDisplay = undefined;

    const res = await dmAgent.post('/api/v1/campaigns/import').send(corrupted);
    expect(res.status).toBe(201);
    const imported = res.body;

    const encs = await dmAgent.get(`/api/v1/campaigns/${imported.id}/encounters`);
    const importedExact = encs.body.find((e: { name: string }) => e.name === 'Tactical showdown');
    const importedHiddenMode = encs.body.find((e: { name: string }) => e.name === 'Gritty narrative fight');
    expect(importedExact.monsterHpDisplay).toBe('band');
    expect(importedHiddenMode.monsterHpDisplay).toBe('band');
  });
});

describe('campaign import — how a character is doing', () => {
  let ctx: TestAppContext;
  let dm: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    dm = request.agent(ctx.app.getHttpServer());
    await dm.post('/api/v1/auth/setup').send({ username: 'state-dm', password: 'dm-password-1' });
  });
  afterAll(async () => {
    await closeTestApp(ctx);
  });

  const stats = { STR: 16, DEX: 14, CON: 14, INT: 10, WIS: 12, CHA: 8 };
  const made = async (path: string, body: object) => {
    const res = await dm.post(`/api/v1${path}`).send(body);
    expect(res.status).toBe(201);
    return res.body;
  };
  const partyOf = async (id: number): Promise<Array<Record<string, unknown> & { id: number; name: string }>> =>
    (await dm.get(`/api/v1/campaigns/${id}/characters`)).body;
  const exported = async (id: number) => (await dm.get(`/api/v1/campaigns/${id}/export?format=json`)).body;

  it('keeps drafts, dead and retired characters, and everything else on the sheet', async () => {
    const source = (await made('/campaigns', { name: 'Long road' })).id;
    const add = (body: object) => made(`/campaigns/${source}/characters`, body);
    await add({ name: 'Blank' });
    await add({ name: 'Held', className: 'Fighter', stats, ac: 16, hpMax: 12, status: 'draft' });
    await add({ name: 'Fallen', hpMax: 12, hpCurrent: 0, status: 'dead', deathState: 'dead', deathSaveFailures: 3 });
    await add({ name: 'Retired', status: 'retired' });
    await add({ name: 'Away', status: 'inactive' });
    await add({
      name: 'Active', hpMax: 12, hpTemp: 4, eac: 14, kac: 15, spMax: 9, spCurrent: 3, rpMax: 5, rpCurrent: 2,
      resistances: ['fire'], vulnerabilities: ['cold'], immunities: ['poison'],
      resources: { rage: { max: 3, used: 1, name: 'Rage' } },
    });

    const copy = (await made('/campaigns/import', await exported(source))).id;
    const before = await partyOf(source);
    const after = await partyOf(copy);
    expect(after.map((c) => [c.name, c.status])).toEqual(before.map((c) => [c.name, c.status]));
    const installLocal = { id: null, campaignId: null, ownerUserId: null, createdAt: null, updatedAt: null };
    expect(after.map((c) => ({ ...c, ...installLocal }))).toEqual(before.map((c) => ({ ...c, ...installLocal })));

    // Only the active character joins a new fight.
    const fight = await made(`/campaigns/${copy}/encounters`, { name: 'Next' });
    expect(fight.combatants.map((c: { name: string }) => c.name)).toEqual(['Active']);
    // A full sheet that was a draft on purpose stays one after an edit.
    const held = after.find((c) => c.name === 'Held')!;
    expect((await dm.patch(`/api/v1/characters/${held.id}`).send({ notes: 'Not yet.' })).body.status).toBe('draft');
  });

  it('a handoff keeps where the party got to; a published copy starts fresh', async () => {
    const source = (await made('/campaigns', { name: 'Handed on' })).id;
    const sheet = {
      hpMax: 12, hpCurrent: 7, spMax: 9, spCurrent: 6, rpMax: 5, rpCurrent: 4,
      resistances: ['fire'], vulnerabilities: ['cold'], immunities: ['poison'],
      resources: { rage: { max: 3, used: 2, name: 'Rage' } },
    };
    await made(`/campaigns/${source}/characters`, { name: 'Ada', ...sheet });
    const file = async (query: string) => (await dm.get(`/api/v1/campaigns/${source}/export?format=json&${query}`)).body;
    const arrives = async (doc: object) => (await partyOf((await made('/campaigns/import', doc)).id))[0];
    const handoff = await file('profile=handoff');
    const full = { hpCurrent: 12, spCurrent: 9, rpCurrent: 5 };

    expect(await arrives(handoff)).toMatchObject(sheet);
    expect(await arrives(await file('profile=publish&playerContent=true')))
      .toMatchObject({ ...sheet, ...full, resources: { rage: { max: 3, used: 0, name: 'Rage' } } });
    // Files made before this carry the maximum only.
    const { spCurrent, rpCurrent, ...old } = handoff.characters[0];
    expect([spCurrent, rpCurrent]).toEqual([6, 4]);
    expect(await arrives({ ...handoff, characters: [old] })).toMatchObject({ ...sheet, spCurrent: 9, rpCurrent: 5 });
  });

  it('reads a missing or invalid value as that of a new sheet', async () => {
    const characters = [{ name: 'Old file' }, { name: 'Edited file', status: 'ghost', deathState: 7, hpTemp: -3, spMax: 'many', resources: [], immunities: 'fire' }];
    const id = (await made('/campaigns/import', { campaign: { name: 'Odd' }, characters })).id;
    const fresh = { status: 'active', deathState: 'none', hpTemp: 0, spMax: 0, resources: {}, immunities: [] };
    expect(await partyOf(id)).toMatchObject([fresh, fresh]);
  });
});
