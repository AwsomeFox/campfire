import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { DB_HOLDER, type DbHolder } from '../src/db/db.module';
import { CampaignEventsService } from '../src/modules/events/campaign-events.service';
import { setHeartbeatMsForTests } from '../src/modules/events/events.controller';
import { createTestApp, createTestAppNoDevAuth, closeTestApp, type TestAppContext } from './test-app';

const dm = { 'x-dev-role': 'dm', 'x-dev-user': 'dm-1' };
const player = { 'x-dev-role': 'player', 'x-dev-user': 'p-1' };

/**
 * SSE endpoint (issue #4): GET /api/v1/campaigns/:id/events streams thin
 * CampaignEvent change signals emitted from the encounter write paths.
 *
 * supertest buffers the whole response, which never ends for a live SSE stream,
 * so the streaming assertions use a raw http client against the listening test
 * server instead (auth/permission failures still respond with ordinary JSON
 * errors and are asserted via the same raw client's status code).
 */

interface SseConnection {
  status: number;
  contentType: string | undefined;
  /** All JSON-parsed `data:` payloads seen so far (includes keepalive pings). */
  events: unknown[];
  /**
   * True once the underlying response stream ended — i.e. Node emitted 'end'
   * (clean completion) or 'close' (socket torn down). This fires for EITHER
   * endpoint: the server completing the Observable (the issue #527 revocation
   * teardown) OR the local client calling close() (req.destroy). A test that
   * wants to assert the SERVER initiated the close must pair `ended` with a
   * no-more-frames check (wait a beat, assert events.length is unchanged) and
   * must NOT have called close() itself — otherwise this flag only proves the
   * stream is no longer delivering frames, not who closed it.
   */
  ended: boolean;
  waitFor: (pred: (event: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  /**
   * Resolves when the response stream ends (see `ended`), rejecting after
   * timeoutMs if frames keep flowing. Same caveat as `ended`: this resolves for
   * either endpoint, so the revocation test pairs it with a no-more-frames
   * assertion to prove the SERVER closed the stream rather than the client.
   */
  waitForClose: (timeoutMs?: number) => Promise<void>;
  close: () => void;
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    if (server.listening) {
      resolve((server.address() as AddressInfo).port);
      return;
    }
    server.listen(0, () => resolve((server.address() as AddressInfo).port));
  });
}

function connectSse(port: number, path: string, headers: Record<string, string> = {}): Promise<SseConnection> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, headers: { accept: 'text/event-stream', ...headers } },
      (res) => {
        const events: unknown[] = [];
        const waiters: Array<{ pred: (event: Record<string, unknown>) => boolean; settle: (event: Record<string, unknown>) => void }> = [];
        const closeWaiters: Array<() => void> = [];
        let buffer = '';
        let ended = false;
        res.setEncoding('utf8');
        const fireCloseWaiters = () => {
          if (ended) return;
          ended = true;
          for (const fn of closeWaiters) fn();
        };
        // The server completes the Observable (issue #527 revocation) -> Node's response
        // stream emits 'end' (clean completion) or 'close' (underlying socket torn down).
        // Either signals the stream is no longer delivering frames.
        res.on('end', fireCloseWaiters);
        res.on('close', fireCloseWaiters);
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let sep: number;
          while ((sep = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            const data = block
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice('data:'.length).trimStart())
              .join('\n');
            if (!data) continue;
            let parsed: unknown;
            try {
              parsed = JSON.parse(data);
            } catch {
              continue;
            }
            events.push(parsed);
            if (typeof parsed === 'object' && parsed !== null) {
              const event = parsed as Record<string, unknown>;
              for (let i = waiters.length - 1; i >= 0; i -= 1) {
                if (waiters[i].pred(event)) {
                  const [waiter] = waiters.splice(i, 1);
                  waiter.settle(event);
                }
              }
            }
          }
        });
        resolve({
          status: res.statusCode ?? 0,
          contentType: res.headers['content-type'],
          events,
          get ended() {
            return ended;
          },
          waitFor: (pred, timeoutMs = 4000) =>
            new Promise((resolveWait, rejectWait) => {
              const existing = events.find(
                (e): e is Record<string, unknown> => typeof e === 'object' && e !== null && pred(e as Record<string, unknown>),
              );
              if (existing) {
                resolveWait(existing);
                return;
              }
              const timer = setTimeout(() => rejectWait(new Error(`timed out after ${timeoutMs}ms waiting for SSE event`)), timeoutMs);
              waiters.push({
                pred,
                settle: (event) => {
                  clearTimeout(timer);
                  resolveWait(event);
                },
              });
            }),
          waitForClose: (timeoutMs = 5000) =>
            new Promise((resolveWait, rejectWait) => {
              if (ended) {
                resolveWait();
                return;
              }
              const timer = setTimeout(
                () => rejectWait(new Error(`stream did not close within ${timeoutMs}ms`)),
                timeoutMs,
              );
              closeWaiters.push(() => {
                clearTimeout(timer);
                resolveWait();
              });
            }),
          close: () => req.destroy(),
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('campaign events SSE (e2e, dev auth)', () => {
  let ctx: TestAppContext;
  let port: number;
  let campaignId: number;
  let otherCampaignId: number;
  const open: SseConnection[] = [];

  beforeAll(async () => {
    ctx = await createTestApp();
    const server = ctx.app.getHttpServer() as http.Server;

    const campRes = await request(server).post('/api/v1/campaigns').set(dm).send({ name: 'SSE Campaign' });
    campaignId = campRes.body.id;
    const otherRes = await request(server).post('/api/v1/campaigns').set(dm).send({ name: 'Other Campaign' });
    otherCampaignId = otherRes.body.id;

    port = await listen(server);
  });

  afterAll(async () => {
    for (const conn of open) conn.close();
    await closeTestApp(ctx);
  });

  async function openStream(cid: number, headers: Record<string, string>): Promise<SseConnection> {
    const conn = await connectSse(port, `/api/v1/campaigns/${cid}/events`, headers);
    open.push(conn);
    return conn;
  }

  it('opens a text/event-stream for a campaign member', async () => {
    const conn = await openStream(campaignId, player);
    expect(conn.status).toBe(200);
    expect(conn.contentType).toContain('text/event-stream');
    conn.close();
  });

  it('delivers encounter.updated to a connected member across the write paths', async () => {
    const server = ctx.app.getHttpServer();
    const conn = await openStream(campaignId, player);

    // #754: omit defaults to DM-only and skips the create SSE tip; pass false to observe the event.
    const createRes = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/encounters`)
      .set(dm)
      .send({ name: 'Ambush', hidden: false });
    expect(createRes.status).toBe(201);
    const encounterId = createRes.body.id;

    const created = await conn.waitFor((e) => e.type === 'encounter.updated' && e.encounterId === encounterId);
    expect(created.campaignId).toBe(campaignId);
    expect(typeof created.at).toBe('string');

    // Combatant add -> another update event.
    const addRes = await request(server)
      .post(`/api/v1/encounters/${encounterId}/combatants`)
      .set(dm)
      .send({ kind: 'monster', name: 'Goblin', hpMax: 7 });
    expect(addRes.status).toBe(201);
    await conn.waitFor((e) => e.type === 'encounter.updated' && e.encounterId === encounterId && conn.events.indexOf(e) > conn.events.indexOf(created));

    // Full flow: roll initiative -> start -> combatant HP patch -> next turn -> end,
    // each write pushing a fresh signal to the open stream.
    let seen = conn.events.length;
    const expectNextUpdate = async () => {
      await conn.waitFor((e) => e.type === 'encounter.updated' && e.encounterId === encounterId && conn.events.indexOf(e) >= seen);
      seen = conn.events.length;
    };

    expect((await request(server).post(`/api/v1/encounters/${encounterId}/roll-initiative`).set(dm)).status).toBe(201);
    await expectNextUpdate();

    expect((await request(server).post(`/api/v1/encounters/${encounterId}/start`).set(dm)).status).toBe(201);
    await expectNextUpdate();

    const combatantId = addRes.body.id;
    expect((await request(server).patch(`/api/v1/encounters/${encounterId}/combatants/${combatantId}`).set(dm).send({ hpDelta: -3 })).status).toBe(200);
    await expectNextUpdate();

    expect((await request(server).post(`/api/v1/encounters/${encounterId}/next-turn`).set(dm)).status).toBe(201);
    await expectNextUpdate();

    expect((await request(server).post(`/api/v1/encounters/${encounterId}/end`).set(dm)).status).toBe(201);
    await expectNextUpdate();

    conn.close();
  });

  it('emits encounter.deleted when an encounter is removed', async () => {
    const server = ctx.app.getHttpServer();
    const conn = await openStream(campaignId, player);

    // #754: prep entities are private-by-default; this asserts a player's stream
    // receives the delete signal, so the encounter must be created player-visible.
    const createRes = await request(server).post(`/api/v1/campaigns/${campaignId}/encounters`).set(dm).send({ name: 'Doomed', hidden: false });
    const encounterId = createRes.body.id;

    expect((await request(server).delete(`/api/v1/encounters/${encounterId}`).set(dm)).status).toBe(200);
    const deleted = await conn.waitFor((e) => e.type === 'encounter.deleted' && e.encounterId === encounterId);
    expect(deleted.campaignId).toBe(campaignId);
    conn.close();
  });

  it('issue #421: sheet edits emit character.updated (no encounterId) and mirror HP into a running fight', async () => {
    const server = ctx.app.getHttpServer();
    const conn = await openStream(campaignId, player);

    const characterId = (
      await request(server)
        .post(`/api/v1/campaigns/${campaignId}/characters`)
        .set(dm)
        .send({ name: 'Aria', hpCurrent: 20, hpMax: 20, stats: { STR: 10 }, ownerUserId: 'dev:p-1' })
    ).body.id as number;

    const createdTick = await conn.waitFor(
      (e) => e.type === 'character.updated' && e.characterId === characterId,
    );
    expect(createdTick.campaignId).toBe(campaignId);
    expect(createdTick.userId).toBe('dev:dm-1');
    expect(createdTick).not.toHaveProperty('encounterId');

    const encRes = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/encounters`)
      .set(dm)
      // #754: player-visible so the sheet-HP mirror emits encounter.updated onto
      // the player's stream (hidden encounters are gated off the shared stream).
      .send({ name: 'Sheet sync fight', hidden: false });
    expect(encRes.status).toBe(201);
    const encounterId = encRes.body.id as number;
    const combatant = (encRes.body.combatants as Array<{ id: number; characterId: number | null }>).find(
      (c) => c.characterId === characterId,
    );
    expect(combatant).toBeTruthy();

    expect((await request(server).post(`/api/v1/encounters/${encounterId}/roll-initiative`).set(dm)).status).toBe(201);
    expect((await request(server).post(`/api/v1/encounters/${encounterId}/start`).set(dm)).status).toBe(201);

    const seen = conn.events.length;
    const patch = await request(server)
      .patch(`/api/v1/characters/${characterId}`)
      .set(dm)
      .send({ stats: { STR: 18 }, hpCurrent: 12 });
    expect(patch.status).toBe(200);
    expect(patch.body.stats.STR).toBe(18);

    const sheetTick = await conn.waitFor(
      (e) => e.type === 'character.updated' && e.characterId === characterId && conn.events.indexOf(e) >= seen,
    );
    expect(sheetTick.userId).toBe('dev:dm-1');
    // Running encounter also gets an encounter.updated so tracker HP reconciles.
    await conn.waitFor(
      (e) => e.type === 'encounter.updated' && e.encounterId === encounterId && conn.events.indexOf(e) >= seen,
    );

    const encGet = await request(server).get(`/api/v1/encounters/${encounterId}`).set(player);
    const row = (encGet.body.combatants as Array<{ id: number; hpCurrent: number }>).find((c) => c.id === combatant!.id);
    expect(row?.hpCurrent).toBe(12);

    conn.close();
  });

  it('issue #1901: equipping/unequipping an inventory item emits character.updated so the encounter action list refetches', async () => {
    const server = ctx.app.getHttpServer();
    const conn = await openStream(campaignId, player);

    const characterId = (
      await request(server)
        .post(`/api/v1/campaigns/${campaignId}/characters`)
        .set(dm)
        .send({ name: 'Equip Tick PC', ownerUserId: 'dev:dm-1' })
    ).body.id as number;

    const itemId = (
      await request(server)
        .post(`/api/v1/campaigns/${campaignId}/inventory`)
        .set(dm)
        .send({ name: 'Longsword', ownerType: 'character', characterId })
    ).body.id as number;

    const seenBeforeEquip = conn.events.length;
    const equipRes = await request(server)
      .patch(`/api/v1/inventory/${itemId}`)
      .set(dm)
      .send({ equipped: true, equipSlot: 'main-hand' });
    expect(equipRes.status).toBe(200);
    const equipTick = await conn.waitFor(
      (e) => e.type === 'character.updated' && e.characterId === characterId && conn.events.indexOf(e) >= seenBeforeEquip,
    );
    expect(equipTick.campaignId).toBe(campaignId);

    // A qty-only write (no equip change) emits no additional character.updated tick.
    const seenBeforeQty = conn.events.length;
    const qtyRes = await request(server)
      .patch(`/api/v1/inventory/${itemId}`)
      .set(dm)
      .send({ qtyDelta: 1, idempotencyKey: `qty-only-${itemId}` });
    expect(qtyRes.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(conn.events.slice(seenBeforeQty).some((e) => (e as { type?: string }).type === 'character.updated')).toBe(false);

    const seenBeforeUnequip = conn.events.length;
    const unequipRes = await request(server).patch(`/api/v1/inventory/${itemId}`).set(dm).send({ equipped: false });
    expect(unequipRes.status).toBe(200);
    const unequipTick = await conn.waitFor(
      (e) => e.type === 'character.updated' && e.characterId === characterId && conn.events.indexOf(e) >= seenBeforeUnequip,
    );
    expect(unequipTick.campaignId).toBe(campaignId);

    conn.close();
  });

  it('issue #1901 rework: renaming an equipped action-granting item emits character.updated (derived source label changed)', async () => {
    const server = ctx.app.getHttpServer();
    const conn = await openStream(campaignId, player);

    const characterId = (
      await request(server)
        .post(`/api/v1/campaigns/${campaignId}/characters`)
        .set(dm)
        .send({ name: 'Rename Tick PC', ownerUserId: 'dev:dm-1' })
    ).body.id as number;

    const itemId = (
      await request(server)
        .post(`/api/v1/campaigns/${campaignId}/inventory`)
        .set(dm)
        .send({ name: 'Rusty Dagger', ownerType: 'character', characterId })
    ).body.id as number;

    await request(server)
      .patch(`/api/v1/inventory/${itemId}`)
      .set(dm)
      .send({
        equipped: true,
        equipSlot: 'off-hand',
        equippedAction: { name: 'Dagger Stab', kind: 'melee', toHit: '+5', damage: '1d4+2 piercing', notes: '' },
      });

    // Renaming the equipped item changes the merged action list's DERIVED `source`
    // ("equipped: <item name>") without touching equipped/equipSlot/equippedAction, so
    // this must still tick — none of the other change-detection flags would catch it.
    const seenBeforeRename = conn.events.length;
    const renameRes = await request(server).patch(`/api/v1/inventory/${itemId}`).set(dm).send({ name: 'Envenomed Dagger' });
    expect(renameRes.status).toBe(200);
    const renameTick = await conn.waitFor(
      (e) => e.type === 'character.updated' && e.characterId === characterId && conn.events.indexOf(e) >= seenBeforeRename,
    );
    expect(renameTick.campaignId).toBe(campaignId);

    // Renaming a plain (non-equipped, non-action) item is still silent — this isn't a
    // blanket "any rename ticks" regression.
    const plainItemId = (
      await request(server)
        .post(`/api/v1/campaigns/${campaignId}/inventory`)
        .set(dm)
        .send({ name: 'Rope', ownerType: 'character', characterId })
    ).body.id as number;
    const seenBeforePlainRename = conn.events.length;
    const plainRenameRes = await request(server).patch(`/api/v1/inventory/${plainItemId}`).set(dm).send({ name: 'Silk Rope' });
    expect(plainRenameRes.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(conn.events.slice(seenBeforePlainRename).some((e) => (e as { type?: string }).type === 'character.updated')).toBe(false);

    conn.close();
  });

  it('issue #2097: deleting an equipped weapon ticks even though its action was never stored', async () => {
    const server = ctx.app.getHttpServer();
    const conn = await openStream(campaignId, player);

    const characterId = (
      await request(server)
        .post(`/api/v1/campaigns/${campaignId}/characters`)
        .set(dm)
        .send({ name: 'Delete Tick PC', ownerUserId: 'dev:dm-1', level: 5, stats: { STR: 16 } })
    ).body.id as number;
    const itemId = (
      await request(server)
        .post(`/api/v1/campaigns/${campaignId}/inventory`)
        .set(dm)
        .send({ name: 'Doomed Blade', ownerType: 'character', characterId })
    ).body.id as number;
    await request(server).patch(`/api/v1/inventory/${itemId}`).set(dm).send({ equipped: true, equipSlot: 'delete-slot' });
    // Drain the setup's own ticks (character create, equip) before sampling a baseline —
    // otherwise an in-flight frame lands after `seenBeforeDelete` and the assertions below
    // read it as the delete's.
    await conn.waitFor((e) => e.type === 'character.updated' && e.characterId === characterId);
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Review (chatgpt-codex-connector P2): this used to be gated on the stored
    // `equippedAction` being non-null. With derived actions computed on read that column is
    // null for exactly the compendium weapons whose action IS derived, so the gate excluded
    // the common case and an open encounter card kept offering a deleted attack.
    const seenBeforeDelete = conn.events.length;
    const deleteRes = await request(server).delete(`/api/v1/inventory/${itemId}`).set(dm);
    expect(deleteRes.status).toBe(200);
    const deleteTick = await conn.waitFor(
      (e) => e.type === 'character.updated' && e.characterId === characterId && conn.events.indexOf(e) >= seenBeforeDelete,
    );
    expect(deleteTick.campaignId).toBe(campaignId);

    conn.close();
  });

  it("issue #2097: switching the campaign's rule system ticks every character holding a derived action", async () => {
    const server = ctx.app.getHttpServer();
    // A campaign of its own: this switches mechanics, which every other spec in this file
    // would otherwise inherit.
    const ownCampaignId = (await request(server).post('/api/v1/campaigns').set(dm).send({ name: 'Mechanics Tick' })).body.id as number;
    const conn = await openStream(ownCampaignId, dm);

    const characterId = (
      await request(server)
        .post(`/api/v1/campaigns/${ownCampaignId}/characters`)
        .set(dm)
        .send({ name: 'System Tick PC', level: 5, stats: { STR: 16 } })
    ).body.id as number;
    const itemId = (
      await request(server)
        .post(`/api/v1/campaigns/${ownCampaignId}/inventory`)
        .set(dm)
        .send({ name: 'System Blade', ownerType: 'character', characterId })
    ).body.id as number;
    await request(server).patch(`/api/v1/inventory/${itemId}`).set(dm).send({ equipped: true, equipSlot: 'system-slot' });
    // Drain the setup's own ticks (character create, equip) before sampling a baseline.
    await conn.waitFor((e) => e.type === 'character.updated' && e.characterId === characterId);
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Review (chatgpt-codex-connector P2): read-time derivation removed the invalidation
    // WORK (there are no stored actions to clear) but not the need to announce — every
    // derived action changes the instant this commits, and RunSessionPage refreshes its
    // merged-action cache only on `character.updated`.
    const profile = {
      slug: 'sse-tick-hack',
      label: 'SSE Tick Hack',
      mechanicsSummary: 'A homebrew system used to switch a campaign mid-test.',
      abilityTable: 'sw-banded',
      abilityCap: 2,
      saves: ['Grit'],
      acMode: 'ascending',
      acAnchor: 10,
      initiativeMode: 'group',
      initiativeDie: 6,
      initiativeUsesDexMod: false,
      tiebreak: 'order-only',
      conditions: ['Soaked'],
    };
    const seenBeforeSwitch = conn.events.length;
    const switched = await request(server)
      .patch(`/api/v1/campaigns/${ownCampaignId}`)
      .set(dm)
      .send({ ruleSystem: profile.slug, customMechanicsProfile: profile });
    expect(switched.status).toBe(200);
    const switchTick = await conn.waitFor(
      (e) => e.type === 'character.updated' && e.characterId === characterId && conn.events.indexOf(e) >= seenBeforeSwitch,
    );
    expect(switchTick.campaignId).toBe(ownCampaignId);

    // Resending the SAME mechanics is a no-op and must stay silent — a full-object REST or
    // MCP client resends `customMechanicsProfile` on every PATCH, and treating that as a
    // change would invalidate every open card on an unrelated edit.
    const seenBeforeNoop = conn.events.length;
    const noop = await request(server)
      .patch(`/api/v1/campaigns/${ownCampaignId}`)
      .set(dm)
      .send({ name: 'Mechanics Tick Renamed', ruleSystem: profile.slug, customMechanicsProfile: profile });
    expect(noop.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(conn.events.slice(seenBeforeNoop).some((e) => (e as { type?: string }).type === 'character.updated')).toBe(false);

    conn.close();
  });

  it('invalidates the authoritative next-session projection on create, reschedule, RSVP, and cancellation', async () => {
    const server = ctx.app.getHttpServer();
    const conn = await openStream(campaignId, player);

    let seen = conn.events.length;
    const expectScheduleUpdate = async (scheduleId: number) => {
      const event = await conn.waitFor(
        (e) => e.type === 'schedule.updated' && e.scheduleId === scheduleId && conn.events.indexOf(e) >= seen,
      );
      seen = conn.events.length;
      expect(event.campaignId).toBe(campaignId);
      expect(typeof event.at).toBe('string');
    };

    const created = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/schedule`)
      .set(dm)
      .send({
        scheduledAt: '2098-08-10T18:00:00Z',
        durationMinutes: 180,
        title: 'First plan',
        location: 'Old table',
        notes: 'Bring dice',
      });
    expect(created.status).toBe(201);
    const scheduleId = created.body.id as number;
    await expectScheduleUpdate(scheduleId);

    const afterCreate = await request(server).get(`/api/v1/campaigns/${campaignId}/summary`).set(player);
    expect(afterCreate.status).toBe(200);
    expect(afterCreate.body.inProgressSession).toBeNull();
    expect(afterCreate.body.nextSession).toMatchObject({
      id: scheduleId,
      scheduledAt: '2098-08-10T18:00:00.000Z',
      durationMinutes: 180,
      title: 'First plan',
      location: 'Old table',
      notes: 'Bring dice',
      rsvps: [],
    });

    const rescheduled = await request(server)
      .patch(`/api/v1/schedule/${scheduleId}`)
      .set(dm)
      .send({
        scheduledAt: '2098-08-17T19:30:00Z',
        durationMinutes: 240,
        title: 'Replacement plan',
        location: 'New table',
        notes: 'Bring minis',
      });
    expect(rescheduled.status).toBe(200);
    await expectScheduleUpdate(scheduleId);

    const afterReschedule = await request(server).get(`/api/v1/campaigns/${campaignId}/summary`).set(player);
    expect(afterReschedule.body.nextSession).toMatchObject({
      id: scheduleId,
      scheduledAt: '2098-08-17T19:30:00.000Z',
      durationMinutes: 240,
      title: 'Replacement plan',
      location: 'New table',
      notes: 'Bring minis',
      rsvps: [],
    });

    const rsvp = await request(server).put(`/api/v1/schedule/${scheduleId}/rsvp`).set(player).send({ status: 'yes' });
    expect(rsvp.status).toBe(200);
    await expectScheduleUpdate(scheduleId);
    const afterRsvp = await request(server).get(`/api/v1/campaigns/${campaignId}/summary`).set(player);
    expect(afterRsvp.body.nextSession.rsvps).toEqual([
      expect.objectContaining({ userId: 'dev:p-1', status: 'yes' }),
    ]);

    const cancelled = await request(server).delete(`/api/v1/schedule/${scheduleId}`).set(dm).send({});
    expect(cancelled.status).toBe(200);
    await expectScheduleUpdate(scheduleId);
    const afterCancel = await request(server).get(`/api/v1/campaigns/${campaignId}/summary`).set(player);
    expect(afterCancel.body.inProgressSession).toBeNull();
    expect(afterCancel.body.nextSession).toBeNull();

    conn.close();
  });

  it('scopes events to their campaign — a stream on another campaign stays silent', async () => {
    const server = ctx.app.getHttpServer();
    const conn = await openStream(otherCampaignId, dm);

    const createRes = await request(server).post(`/api/v1/campaigns/${campaignId}/encounters`).set(dm).send({ name: 'Elsewhere' });
    expect(createRes.status).toBe(201);

    await sleep(400);
    const campaignEvents = conn.events.filter(
      (e) => typeof e === 'object' && e !== null && (e as Record<string, unknown>).type !== 'ping',
    );
    expect(campaignEvents).toHaveLength(0);
    conn.close();
  });

  it('issue #2126: the server survives a client disconnecting at a heartbeat boundary', async () => {
    // Shrink the heartbeat so the disconnect lands within a heartbeat interval and the server
    // has to tear down an active SSE subscription. This verifies the PRIMARY fix: the
    // takeUntil(req/stream close) completes the Observable synchronously when the client goes,
    // so the heartbeat interval is unsubscribed before it can write into the dead pipe.
    //
    // Note (review feedback): Node auto-unpipes a destroyed response, so this test cannot
    // deterministically reproduce the exact write-after-close crash that motivated the fix —
    // that race is inherently TOCTOU (a few-microsecond window between TCP RST and the close
    // event). The test instead proves the observable teardown path works (the server stays up
    // and the endpoint accepts new connections after a disconnect), which is the user-visible
    // symptom the fix resolves. The process-level ERR_STREAM_WRITE_AFTER_END handler is the
    // defense-in-depth for the irreproducible race.
    setHeartbeatMsForTests(200);
    try {
      const server = ctx.app.getHttpServer();
      // Open a stream, wait for at least one heartbeat to confirm the interval is live, then
      // destroy the socket — this is exactly what the dashboard rail panel unmount does
      // (sseReconnect dispose → fetch reader cancel). Before the fix, the heartbeat interval
      // kept writing to the destroyed response in the TOCTOU window before Nest's
      // request.on('close') fired, emitting an unhandled 'error' that silently killed the process.
      const conn = await openStream(campaignId, player);
      await conn.waitFor((e) => (e as Record<string, unknown>).type === 'ping', 5000);
      conn.close();

      // Wait past TWO heartbeat ticks so the interval has fired into the dead pipe at least
      // once after the disconnect. If the takeUntil(req 'close') fix is absent, the process is
      // dead by this point (the process-level uncaughtException handler is defense-in-depth).
      await sleep(500);

      // The server must still be alive and serving requests — this 200 proves it did not crash.
      const healthRes = await request(server).get('/api/v1/me').set(player);
      expect(healthRes.status).toBe(200);

      // Open a SECOND stream after the disconnect to prove the SSE endpoint itself still works
      // (not just non-streaming routes). This catches a half-dead state where the endpoint
      // throws on reconnect because of stale Observable state.
      const conn2 = await openStream(campaignId, player);
      expect(conn2.status).toBe(200);
      conn2.close();
    } finally {
      setHeartbeatMsForTests(25_000);
    }
  });
});

describe('campaign events SSE (e2e, real auth)', () => {
  let ctx: TestAppContext;
  let port: number;
  let campaignId: number;
  let adminCookie: string;
  let outsiderCookie: string;
  const open: SseConnection[] = [];

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const server = ctx.app.getHttpServer() as http.Server;

    const adminAgent = request.agent(server);
    const setupRes = await adminAgent.post('/api/v1/auth/setup').send({ username: 'admin', password: 'admin-password-1' });
    expect(setupRes.status).toBe(201);
    adminCookie = (setupRes.headers['set-cookie'] as unknown as string[])[0].split(';')[0];

    // A regular (non-admin) user with no campaign membership.
    const userRes = await adminAgent.post('/api/v1/users').send({ username: 'outsider', password: 'outsider-password-1' });
    expect(userRes.status).toBe(201);
    const loginRes = await request(server).post('/api/v1/auth/login').send({ username: 'outsider', password: 'outsider-password-1' });
    expect(loginRes.status).toBe(201);
    outsiderCookie = (loginRes.headers['set-cookie'] as unknown as string[])[0].split(';')[0];

    const campRes = await adminAgent.post('/api/v1/campaigns').send({ name: 'Cookie Campaign' });
    campaignId = campRes.body.id;

    port = await listen(server);
  });

  afterAll(async () => {
    for (const conn of open) conn.close();
    await closeTestApp(ctx);
  });

  it('rejects an unauthenticated stream with 401', async () => {
    const conn = await connectSse(port, `/api/v1/campaigns/${campaignId}/events`);
    open.push(conn);
    expect(conn.status).toBe(401);
    conn.close();
  });

  it('rejects a non-member with 403', async () => {
    const conn = await connectSse(port, `/api/v1/campaigns/${campaignId}/events`, { cookie: outsiderCookie });
    open.push(conn);
    expect(conn.status).toBe(403);
    conn.close();
  });

  it('streams events to a cookie-authenticated member', async () => {
    const server = ctx.app.getHttpServer();
    const conn = await connectSse(port, `/api/v1/campaigns/${campaignId}/events`, { cookie: adminCookie });
    open.push(conn);
    expect(conn.status).toBe(200);

    const createRes = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/encounters`)
      .set('Cookie', adminCookie)
      .send({ name: 'Cookie Fight', hidden: false });
    expect(createRes.status).toBe(201);

    const event = await conn.waitFor((e) => e.type === 'encounter.updated' && e.encounterId === createRes.body.id);
    expect(event.campaignId).toBe(campaignId);
    conn.close();
  });
});

/**
 * Issue #527 regression: revoking a member must tear down that member's open SSE stream
 * (and ONLY that member's). Membership used to be checked once at stream open, so a removed
 * player kept receiving live event ticks until they themselves disconnected. Now
 * MembersService.remove() emits a `membership.revoked` campaign event and the controller's
 * takeUntil completes the affected subscriber's stream; a bystander on the same campaign is
 * unaffected, and the revoked user reconnecting gets a 403.
 *
 * Uses real cookie sessions (not dev-auth) because revocation flows through a real
 * campaign_members row: MembersService.remove emits userId = String(campaignMembers.userId),
 * which only matches a real user's RequestUser.id (integer string), never a synthetic
 * dev:<name> id. So this suite mirrors the real-auth block above.
 */
describe('campaign events SSE revocation teardown (e2e, real auth) — issue #527', () => {
  let ctx: TestAppContext;
  let port: number;
  let campaignId: number;
  let dmCookie: string;
  let revokeeCookie: string;
  let bystanderCookie: string;
  let revokeeMemberId: number;
  const open: SseConnection[] = [];
  /** Cross-test handles to the two streams opened in the baseline test (the revoke test reuses them). */
  const suiteConns: SseConnection[] = [];

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const server = ctx.app.getHttpServer();

    // DM (admin) sets up the table.
    const dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'dm-527', password: 'dm-password-527' });
    dmCookie = (await dmAgent.post('/api/v1/auth/login').send({ username: 'dm-527', password: 'dm-password-527' }).then((r) => r.headers['set-cookie'][0].split(';')[0]));

    const campRes = await dmAgent.post('/api/v1/campaigns').send({ name: 'Revocation Campaign' });
    expect(campRes.status).toBe(201);
    campaignId = campRes.body.id;

    // Two real players: the one who gets revoked, and a bystander who must keep flowing.
    const revokeeUser = await dmAgent.post('/api/v1/users').send({ username: 'revokee', password: 'revokee-pass-1', serverRole: 'user' });
    expect(revokeeUser.status).toBe(201);
    const revokeeId = revokeeUser.body.id as number;

    const bystanderUser = await dmAgent.post('/api/v1/users').send({ username: 'bystander', password: 'bystander-pass-1', serverRole: 'user' });
    expect(bystanderUser.status).toBe(201);
    const bystanderId = bystanderUser.body.id as number;

    const addRevokee = await dmAgent.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: revokeeId, role: 'player' });
    expect(addRevokee.status).toBe(201);
    revokeeMemberId = addRevokee.body.id;

    const addBystander = await dmAgent.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: bystanderId, role: 'player' });
    expect(addBystander.status).toBe(201);

    revokeeCookie = (await request(server).post('/api/v1/auth/login').send({ username: 'revokee', password: 'revokee-pass-1' }).then((r) => r.headers['set-cookie'][0].split(';')[0]));
    bystanderCookie = (await request(server).post('/api/v1/auth/login').send({ username: 'bystander', password: 'bystander-pass-1' }).then((r) => r.headers['set-cookie'][0].split(';')[0]));

    port = await listen(server);
  });

  afterAll(async () => {
    for (const conn of open) conn.close();
    await closeTestApp(ctx);
  });

  it('opens a stream for both members and delivers a baseline event to each', async () => {
    const server = ctx.app.getHttpServer();
    const revokeeConn = await connectSse(port, `/api/v1/campaigns/${campaignId}/events`, { cookie: revokeeCookie });
    open.push(revokeeConn);
    const bystanderConn = await connectSse(port, `/api/v1/campaigns/${campaignId}/events`, { cookie: bystanderCookie });
    open.push(bystanderConn);
    expect(revokeeConn.status).toBe(200);
    expect(bystanderConn.status).toBe(200);

    const createRes = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/encounters`)
      .set('Cookie', dmCookie)
      .send({ name: 'Baseline Fight', hidden: false });
    expect(createRes.status).toBe(201);

    // Both members receive the normal encounter.updated tick — confirms the revocation
    // teardown does NOT break ordinary event delivery before any revoke happens.
    const r = await revokeeConn.waitFor((e) => e.type === 'encounter.updated' && e.encounterId === createRes.body.id);
    const b = await bystanderConn.waitFor((e) => e.type === 'encounter.updated' && e.encounterId === createRes.body.id);
    expect(r.campaignId).toBe(campaignId);
    expect(b.campaignId).toBe(campaignId);

    // Stash the connections onto the suite scope for the next test (both still open).
    (revokeeConn as SseConnection & { tag?: string }).tag = 'revokee';
    (bystanderConn as SseConnection & { tag?: string }).tag = 'bystander';
    suiteConns.push(revokeeConn, bystanderConn);
  });

  it('revoking the member closes ONLY their stream, delivers no further frames, and a reconnect 403s; the bystander keeps flowing', async () => {
    const server = ctx.app.getHttpServer();
    const revokeeConn = suiteConns.find((c) => (c as SseConnection & { tag?: string }).tag === 'revokee')!;
    const bystanderConn = suiteConns.find((c) => (c as SseConnection & { tag?: string }).tag === 'bystander')!;
    const framesBeforeRevoke = revokeeConn.events.length;

    // DM removes the revokee. MembersService.remove emits membership.revoked synchronously
    // after the DB delete; the SSE controller's takeUntil completes the stream.
    const removeRes = await request(server)
      .delete(`/api/v1/campaigns/${campaignId}/members/${revokeeMemberId}`)
      .set('Cookie', dmCookie);
    expect(removeRes.status).toBe(204);

    // The affected stream must close. waitForClose rejects if it stays open.
    await revokeeConn.waitForClose(5000);
    expect(revokeeConn.ended).toBe(true);

    // Race-condition boundary: no `data:` frame may slip through after the revoke.
    // Give a beat for any in-flight emission to land; events count must be unchanged.
    await sleep(300);
    expect(revokeeConn.events.length).toBe(framesBeforeRevoke);
    // And critically: no membership.revoked frame was forwarded to the client (it is an
    // internal control signal, filtered out of the data path).
    expect(revokeeConn.events.some((e) => typeof e === 'object' && e !== null && (e as Record<string, unknown>).type === 'membership.revoked')).toBe(false);

    // A reconnect by the now-revoked user gets 403 (requireMember fails) — the drop is
    // permanent until they are re-added.
    const reconnect = await connectSse(port, `/api/v1/campaigns/${campaignId}/events`, { cookie: revokeeCookie });
    open.push(reconnect);
    expect(reconnect.status).toBe(403);

    // The bystander's stream is unaffected: still open, and it keeps receiving the next
    // encounter event (a DM revoking player A must not disconnect player B).
    expect(bystanderConn.ended).toBe(false);
    const nextEncounter = await request(server)
      .post(`/api/v1/campaigns/${campaignId}/encounters`)
      .set('Cookie', dmCookie)
      .send({ name: 'After Revoke Fight', hidden: false });
    expect(nextEncounter.status).toBe(201);
    const stillFlowing = await bystanderConn.waitFor(
      (e) => e.type === 'encounter.updated' && e.encounterId === nextEncounter.body.id,
      5000,
    );
    expect(stillFlowing.campaignId).toBe(campaignId);
  });
});

/**
 * Issue #437: role promotions/demotions must publish `membership.updated` on the
 * SSE data path so two open clients (the affected member + a bystander) see the
 * change without a reload. Unlike membership.revoked, the stream stays open.
 */
describe('campaign events SSE membership.updated (e2e, real auth) — issue #437', () => {
  let ctx: TestAppContext;
  let port: number;
  let campaignId: number;
  let dmCookie: string;
  let playerCookie: string;
  let bystanderCookie: string;
  let playerMemberId: number;
  let playerUserId: number;
  const open: SseConnection[] = [];

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const server = ctx.app.getHttpServer();

    const dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'dm-437', password: 'dm-password-437' });
    dmCookie = (await dmAgent.post('/api/v1/auth/login').send({ username: 'dm-437', password: 'dm-password-437' }).then((r) => r.headers['set-cookie'][0].split(';')[0]));

    const campRes = await dmAgent.post('/api/v1/campaigns').send({ name: 'Role Change Campaign' });
    expect(campRes.status).toBe(201);
    campaignId = campRes.body.id;

    const playerUser = await dmAgent.post('/api/v1/users').send({ username: 'player437', password: 'player-pass-437', serverRole: 'user' });
    expect(playerUser.status).toBe(201);
    playerUserId = playerUser.body.id as number;

    const bystanderUser = await dmAgent.post('/api/v1/users').send({ username: 'bystander437', password: 'bystander-pass-437', serverRole: 'user' });
    expect(bystanderUser.status).toBe(201);

    const addPlayer = await dmAgent.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: playerUserId, role: 'player' });
    expect(addPlayer.status).toBe(201);
    playerMemberId = addPlayer.body.id;

    const addBystander = await dmAgent
      .post(`/api/v1/campaigns/${campaignId}/members`)
      .send({ userId: bystanderUser.body.id, role: 'player' });
    expect(addBystander.status).toBe(201);

    playerCookie = (await request(server).post('/api/v1/auth/login').send({ username: 'player437', password: 'player-pass-437' }).then((r) => r.headers['set-cookie'][0].split(';')[0]));
    bystanderCookie = (await request(server).post('/api/v1/auth/login').send({ username: 'bystander437', password: 'bystander-pass-437' }).then((r) => r.headers['set-cookie'][0].split(';')[0]));

    port = await listen(server);
  });

  afterAll(async () => {
    for (const conn of open) conn.close();
    await closeTestApp(ctx);
  });

  it('promotion delivers membership.updated to both open clients with the new role', async () => {
    const server = ctx.app.getHttpServer();
    const playerConn = await connectSse(port, `/api/v1/campaigns/${campaignId}/events`, { cookie: playerCookie });
    open.push(playerConn);
    const bystanderConn = await connectSse(port, `/api/v1/campaigns/${campaignId}/events`, { cookie: bystanderCookie });
    open.push(bystanderConn);
    expect(playerConn.status).toBe(200);
    expect(bystanderConn.status).toBe(200);

    const promote = await request(server)
      .patch(`/api/v1/campaigns/${campaignId}/members/${playerMemberId}`)
      .set('Cookie', dmCookie)
      .send({ role: 'dm' });
    expect(promote.status).toBe(200);
    expect(promote.body.role).toBe('dm');

    const forPlayer = await playerConn.waitFor(
      (e) => e.type === 'membership.updated' && e.memberId === playerMemberId && e.role === 'dm',
      5000,
    );
    const forBystander = await bystanderConn.waitFor(
      (e) => e.type === 'membership.updated' && e.memberId === playerMemberId && e.role === 'dm',
      5000,
    );
    expect(forPlayer.userId).toBe(String(playerUserId));
    expect(forPlayer.campaignId).toBe(campaignId);
    expect(forBystander.userId).toBe(String(playerUserId));

    // Affected member's /me must reflect the promotion without reconnecting.
    const me = await request(server).get('/api/v1/me').set('Cookie', playerCookie);
    expect(me.status).toBe(200);
    const membership = (me.body.memberships as Array<{ campaignId: number; role: string }>).find(
      (m) => m.campaignId === campaignId,
    );
    expect(membership?.role).toBe('dm');

    // Streams stay open after a role change (unlike membership.revoked).
    expect(playerConn.ended).toBe(false);
    expect(bystanderConn.ended).toBe(false);
    playerConn.close();
    bystanderConn.close();
  });

  it('demotion delivers membership.updated and /me drops DM role while streams stay open', async () => {
    const server = ctx.app.getHttpServer();
    const playerConn = await connectSse(port, `/api/v1/campaigns/${campaignId}/events`, { cookie: playerCookie });
    open.push(playerConn);
    const bystanderConn = await connectSse(port, `/api/v1/campaigns/${campaignId}/events`, { cookie: bystanderCookie });
    open.push(bystanderConn);

    const demote = await request(server)
      .patch(`/api/v1/campaigns/${campaignId}/members/${playerMemberId}`)
      .set('Cookie', dmCookie)
      .send({ role: 'player' });
    expect(demote.status).toBe(200);
    expect(demote.body.role).toBe('player');

    const forPlayer = await playerConn.waitFor(
      (e) => e.type === 'membership.updated' && e.memberId === playerMemberId && e.role === 'player',
      5000,
    );
    await bystanderConn.waitFor(
      (e) => e.type === 'membership.updated' && e.memberId === playerMemberId && e.role === 'player',
      5000,
    );
    expect(forPlayer.userId).toBe(String(playerUserId));

    const me = await request(server).get('/api/v1/me').set('Cookie', playerCookie);
    expect(me.status).toBe(200);
    const membership = (me.body.memberships as Array<{ campaignId: number; role: string }>).find(
      (m) => m.campaignId === campaignId,
    );
    expect(membership?.role).toBe('player');

    expect(playerConn.ended).toBe(false);
    expect(bystanderConn.ended).toBe(false);
  });

  it('an open stream follows the role: no DM frame after a demotion, or after guest DM rights run out', async () => {
    const server = ctx.app.getHttpServer();
    const events = ctx.app.get(CampaignEventsService);
    /** Two frames for DMs, by both ways that keep them from players, and one for everybody. */
    let sent = 0;
    const send = () => {
      sent += 1;
      events.emit({ type: 'secret-approval', campaignId, action: 'granted', tool: 'get_npc', entityId: sent });
      events.emitForAudience({ type: 'encounter.updated', campaignId, encounterId: sent }, (viewer) => viewer.role === 'dm');
      events.emit({ type: 'dice.rolled', campaignId, rollId: sent });
    };
    const received = async (conn: SseConnection): Promise<unknown[]> => {
      send();
      const mine = sent;
      await conn.waitFor((e) => e.type === 'dice.rolled' && e.rollId === mine);
      return (conn.events as Array<Record<string, unknown>>)
        .filter((e) => e.entityId === mine || e.encounterId === mine)
        .map((e) => e.type);
    };
    const DM_FRAMES = ['secret-approval', 'encounter.updated'];
    const setRole = (role: string) =>
      request(server).patch(`/api/v1/campaigns/${campaignId}/members/${playerMemberId}`).set('Cookie', dmCookie).send({ role }).expect(200);

    setHeartbeatMsForTests(50);
    try {
      await setRole('dm');
      const conn = await connectSse(port, `/api/v1/campaigns/${campaignId}/events`, { cookie: playerCookie });
      open.push(conn);
      expect(await received(conn)).toEqual(DM_FRAMES);
      await setRole('player');
      expect(await received(conn)).toEqual([]);
      await setRole('dm');
      expect(await received(conn)).toEqual(DM_FRAMES);
      await setRole('player');

      const grant = await request(server)
        .post(`/api/v1/campaigns/${campaignId}/members/grants`)
        .set('Cookie', dmCookie)
        .send({ granteeUserId: playerUserId, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      expect(grant.status).toBe(201);
      expect(await received(conn)).toEqual(DM_FRAMES);
      // The hour is over: nobody does anything, and nothing announces it.
      ctx.app.get<DbHolder>(DB_HOLDER).raw.prepare('UPDATE campaign_guest_dm_grants SET expires_at = ?').run(new Date(Date.now() - 1000).toISOString());
      const pings = () => conn.events.filter((e) => (e as { type?: string }).type === 'ping').length;
      const before = pings();
      while (pings() < before + 2) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await received(conn)).toEqual([]);
      expect(conn.ended).toBe(false);
    } finally {
      setHeartbeatMsForTests(25_000);
    }
  });
});
