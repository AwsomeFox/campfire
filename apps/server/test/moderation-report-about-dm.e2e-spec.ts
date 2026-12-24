import path from 'node:path';
import Database from 'better-sqlite3';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ModerationService } from '../src/modules/moderation/moderation.service';
import { createTestAppNoDevAuth, closeTestApp, type TestAppContext } from './test-app';

/**
 * A report about a DM goes to the server admins. This suite follows one such report
 * from start to finish with real accounts, and checks both halves of the promise:
 * the people who can act are told, and the person it is about learns nothing.
 *
 * Cast:
 *   operator — server admin, not a member of the campaign.
 *   dm       — the DM the player reports.
 *   coDm     — a second DM at the same table.
 *   player   — files the reports.
 *   adminDm  — runs their own campaign AND is a server admin (the usual self-hosted setup).
 */
describe('a report about a DM reaches a server admin and nobody it should not (e2e)', () => {
  type Agent = ReturnType<typeof request.agent>;
  interface Account {
    agent: Agent;
    id: number;
  }

  let ctx: TestAppContext;
  let server: import('http').Server;
  let baseUrl: string;
  let operator: Account;
  let dm: Account;
  let coDm: Account;
  let player: Account;
  let adminDm: Account;
  let campaignId: number;
  let commentId: number;
  let reportId: number;
  const clients: Client[] = [];

  function openDb(): InstanceType<typeof Database> {
    return new Database(path.join(ctx.dataDir, 'campfire.db'));
  }

  async function newUser(username: string, serverRole: 'user' | 'admin' = 'user'): Promise<Account> {
    const password = `${username}-password-1`;
    const created = await operator.agent.post('/api/v1/users').send({ username, password, serverRole });
    expect(created.status).toBe(201);
    const agent = request.agent(server);
    expect((await agent.post('/api/v1/auth/login').send({ username, password })).status).toBe(201);
    return { agent, id: created.body.id as number };
  }

  /** A campaign run by `owner`, with `members`, and one comment written by the owner. */
  async function campaignWithComment(owner: Account, name: string, members: Array<[Account, 'dm' | 'player']>) {
    const camp = await owner.agent.post('/api/v1/campaigns').send({ name });
    expect(camp.status).toBe(201);
    const id = camp.body.id as number;
    for (const [member, role] of members) {
      const added = await owner.agent.post(`/api/v1/campaigns/${id}/members`).send({ userId: member.id, role });
      expect(added.status).toBe(201);
    }
    const session = await owner.agent.post(`/api/v1/campaigns/${id}/sessions`).send({ title: 'One' });
    expect(session.status).toBe(201);
    const comment = await owner.agent
      .post(`/api/v1/campaigns/${id}/comments`)
      .send({ entityType: 'session', entityId: session.body.id, body: `UNKIND WORDS in ${name}` });
    expect(comment.status).toBe(201);
    return { id, commentId: comment.body.id as number };
  }

  async function report(from: Account, campaign: { id: number; commentId: number }) {
    const res = await from.agent.post(`/api/v1/campaigns/${campaign.id}/moderation/reports`).send({
      targetType: 'comment',
      targetId: campaign.commentId,
      reason: 'harassment',
      details: 'PRIVATE DETAILS from the player',
    });
    expect(res.status).toBe(201);
    return res.body;
  }

  async function alertsOf(account: Account) {
    const res = await account.agent.get('/api/v1/notifications?limit=200');
    expect(res.status).toBe(200);
    const items = (res.body.items ?? res.body) as Array<{ type: string; title: string; body: string; actorName: string }>;
    return items.filter((item) => item.type === 'report_escalated');
  }

  async function mcpFor(account: Account): Promise<Client> {
    const minted = await account.agent.post('/api/v1/tokens').send({ name: 'mcp', scope: 'dm' });
    expect(minted.status).toBe(201);
    const client = new Client({ name: 'report-about-dm-test', version: '0.0.1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${minted.body.token}` } },
      }),
    );
    clients.push(client);
    return client;
  }

  /** Everything a DM can read that could mention a report, as one string per place. */
  async function whatADmCanRead(account: Account, id: number): Promise<Record<string, string>> {
    const base = `/api/v1/campaigns/${id}`;
    const places: Record<string, string> = {};
    for (const [label, url] of [
      ['queue', `${base}/moderation/reports?limit=100`],
      ['activity log', `${base}/audit?limit=500`],
      ['activity log page', `${base}/audit?envelope=1&limit=200`],
      ['activity log filtered', `${base}/audit?limit=500&entityType=moderation_report`],
      ['export', `${base}/export`],
      ['notifications', '/api/v1/notifications?limit=200'],
      ['search', `${base}/search?q=PRIVATE`],
    ]) {
      const res = await account.agent.get(url);
      expect([label, res.status]).toEqual([label, 200]);
      places[label] = res.text;
    }
    const client = await mcpFor(account);
    for (const name of ['read_audit_log', 'export_campaign', 'list_notifications']) {
      const res = await client.callTool({ name, arguments: name === 'list_notifications' ? {} : { campaignId: id } });
      expect(res.isError).toBeFalsy();
      places[`mcp ${name}`] = JSON.stringify(res.content);
    }
    return places;
  }

  function placesThatMention(places: Record<string, string>): string[] {
    return Object.entries(places)
      .filter(([, text]) => /moderation_report|moderation_evidence|moderation\.|report_escalated|PRIVATE DETAILS/.test(text))
      .map(([label]) => label);
  }

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    server = ctx.app.getHttpServer();
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const agent = request.agent(server);
    const setup = await agent.post('/api/v1/auth/setup').send({ username: 'operator', password: 'operator-password-1' });
    expect(setup.status).toBe(201);
    operator = { agent, id: (await agent.get('/api/v1/me')).body.user.id };
    dm = await newUser('reported-dm');
    coDm = await newUser('co-dm');
    player = await newUser('reporting-player');
    adminDm = await newUser('admin-dm', 'admin');

    const campaign = await campaignWithComment(dm, 'Two DMs', [
      [coDm, 'dm'],
      [player, 'player'],
    ]);
    campaignId = campaign.id;
    commentId = campaign.commentId;
    const filed = await report(player, campaign);
    reportId = filed.id;
    expect(filed.status).toBe('escalated');
  });

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await closeTestApp(ctx);
  });

  it('tells every server admin that a report waits, without saying who or what', async () => {
    for (const account of [operator, adminDm]) {
      const alerts = await alertsOf(account);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].actorName).toBe('');
      expect(JSON.stringify(alerts[0])).not.toMatch(/reporting-player|reported-dm|PRIVATE DETAILS|UNKIND WORDS|harassment/);
    }
    for (const account of [dm, coDm, player]) expect(await alertsOf(account)).toHaveLength(0);
    const mine = await player.agent.get(`/api/v1/campaigns/${campaignId}/moderation/reports/${reportId}`);
    expect(mine.body.adminReviewAvailable).toBe(true);
  });

  it('shows the reported DM nothing, anywhere', async () => {
    // Editing the reported comment takes another copy of it, which is recorded too.
    const edited = await dm.agent.patch(`/api/v1/comments/${commentId}`).send({ body: 'nothing to see' });
    expect(edited.status).toBe(200);

    expect(placesThatMention(await whatADmCanRead(dm, campaignId))).toEqual([]);
    const exported = await dm.agent.get(`/api/v1/campaigns/${campaignId}/export`);
    // A count that includes withheld rows would give them away just as well.
    expect(exported.body.auditMeta.truncated).toBe(0);
    expect(exported.body.auditMeta.total).toBe(exported.body.audit.length);
  });

  it('lets the admin open it with a written reason and keeps both log entries', async () => {
    const list = await operator.agent.get('/api/v1/admin/moderation/reports');
    const row = list.body.items.find((item: { id: number }) => item.id === reportId);
    expect(row.campaignName).toBe('Two DMs');
    expect(JSON.stringify(list.body)).not.toContain('UNKIND WORDS');

    const url = `/api/v1/admin/moderation/reports/${reportId}/break-glass`;
    expect((await operator.agent.post(url).send({ justification: 'short' })).status).toBe(400);
    const opened = await operator.agent.post(url).send({ justification: 'A player asked for help with this.' });
    expect(opened.status).toBe(201);
    expect(opened.body.evidence.content).toContain('UNKIND WORDS');

    const db = openDb();
    try {
      const rows = db
        .prepare("SELECT campaign_id FROM audit_log WHERE action = 'moderation.breakglass' AND entity_id = ? ORDER BY id")
        .all(reportId) as Array<{ campaign_id: number | null }>;
      expect(rows.map((entry) => entry.campaign_id)).toEqual([campaignId, null]);
    } finally {
      db.close();
    }
    // The table's own log still shows that an admin read it, to the DM it is not about.
    const asCoDm = await coDm.agent.get(`/api/v1/campaigns/${campaignId}/audit?action=moderation.breakglass`);
    expect(asCoDm.body).toHaveLength(1);
    expect(placesThatMention(await whatADmCanRead(dm, campaignId))).toEqual([]);
  });

  it('stays closed to every campaign DM after the admin settles it', async () => {
    const settled = await operator.agent
      .post(`/api/v1/admin/moderation/reports/${reportId}/resolve`)
      .send({ action: 'resolve', resolution: 'upheld', note: 'Spoke to both.' });
    expect(settled.status).toBe(201);

    const queue = await coDm.agent.get(`/api/v1/campaigns/${campaignId}/moderation/reports`);
    expect(queue.body.items).toEqual([]);
    const evidence = await coDm.agent.get(`/api/v1/campaigns/${campaignId}/moderation/reports/${reportId}/evidence`);
    expect(evidence.status).toBe(403);
    expect(placesThatMention(await whatADmCanRead(dm, campaignId))).toEqual([]);

    const mine = await player.agent.get(`/api/v1/campaigns/${campaignId}/moderation/reports/${reportId}`);
    expect(mine.body).toMatchObject({ status: 'resolved', resolution: 'upheld' });
  });

  it('also tells the admins when a player escalates a report about somebody else', async () => {
    const campaign = await campaignWithComment(coDm, 'Escalated by hand', [
      [player, 'player'],
      [dm, 'player'],
    ]);
    const note = await dm.agent
      .post(`/api/v1/campaigns/${campaign.id}/notes`)
      .send({ body: 'rude note', visibility: 'party_shared' });
    const filed = await player.agent
      .post(`/api/v1/campaigns/${campaign.id}/moderation/reports`)
      .send({ targetType: 'note', targetId: note.body.id, reason: 'harassment' });
    expect(filed.body.status).toBe('open');
    const before = (await alertsOf(operator)).length;
    const escalated = await player.agent
      .post(`/api/v1/campaigns/${campaign.id}/moderation/reports/${filed.body.id}/actions`)
      .send({ action: 'escalate' });
    expect(escalated.status).toBe(201);
    expect(await alertsOf(operator)).toHaveLength(before + 1);
  });

  it('lets a second DM follow the report they made themselves, and only that one', async () => {
    const campaign = await campaignWithComment(dm, 'Reported by a DM', [
      [coDm, 'dm'],
      [player, 'player'],
    ]);
    const mine = await report(coDm, campaign);
    const fromPlayer = await report(player, campaign);
    const base = `/api/v1/campaigns/${campaign.id}/moderation/reports`;

    for (const query of ['', '?status=escalated']) {
      const queue = await coDm.agent.get(`${base}${query}`);
      expect(queue.body.total).toBe(1);
      expect(queue.body.items).toMatchObject([{ id: mine.id, status: 'escalated' }]);
    }
    expect((await coDm.agent.get(`${base}/${mine.id}`)).body).toMatchObject({ id: mine.id, status: 'escalated' });

    const settled = await operator.agent
      .post(`/api/v1/admin/moderation/reports/${mine.id}/resolve`)
      .send({ action: 'resolve', resolution: 'upheld' });
    expect(settled.status).toBe(201);
    const after = await coDm.agent.get(base);
    expect(after.body.items).toMatchObject([{ id: mine.id, status: 'resolved', resolution: 'upheld' }]);

    // Following it is all: what was copied stays with the admins, and so does the other report.
    for (const url of [`${mine.id}/evidence`, `${mine.id}/export`, `${fromPlayer.id}`, `${fromPlayer.id}/evidence`]) {
      expect([url, (await coDm.agent.get(`${base}/${url}`)).status]).toEqual([url, 403]);
    }
    const act = await coDm.agent.post(`${base}/${mine.id}/actions`).send({ action: 'resolve', resolution: 'rejected' });
    expect(act.status).toBe(403);
    expect(placesThatMention(await whatADmCanRead(dm, campaign.id))).toEqual([]);
    expect((await dm.agent.get(`${base}/${mine.id}`)).status).toBe(404);
  });

  /** A player's report about another player's note, which the campaign's DM has withheld. */
  async function withheldNoteReport(name: string) {
    const campaign = await campaignWithComment(coDm, name, [
      [player, 'player'],
      [dm, 'player'],
    ]);
    const note = await dm.agent
      .post(`/api/v1/campaigns/${campaign.id}/notes`)
      .send({ body: 'rude note', visibility: 'party_shared' });
    const base = `/api/v1/campaigns/${campaign.id}/moderation/reports`;
    const filed = await player.agent.post(base).send({ targetType: 'note', targetId: note.body.id, reason: 'harassment' });
    const actions = `${base}/${filed.body.id}/actions`;
    expect((await coDm.agent.post(actions).send({ action: 'quarantine' })).status).toBe(201);
    return { id: filed.body.id as number, noteId: note.body.id as number, actions };
  }

  it('does nothing and tells nobody when an escalation is repeated', async () => {
    const { id, actions } = await withheldNoteReport('Escalated twice');
    const before = (await alertsOf(operator)).length;
    const [first, second] = await Promise.all([
      player.agent.post(actions).send({ action: 'escalate', note: 'please look' }),
      player.agent.post(actions).send({ action: 'escalate', note: 'please look' }),
    ]);
    const again = await player.agent.post(actions).send({ action: 'escalate', note: 'something else' });
    expect([first.status, second.status, again.status]).toEqual([201, 201, 201]);
    expect(again.body).toMatchObject({ status: 'escalated', escalationReason: 'please look', updatedAt: first.body.updatedAt });
    expect(await alertsOf(operator)).toHaveLength(before + 1);
    const db = openDb();
    try {
      const rows = db.prepare("SELECT id FROM audit_log WHERE action = 'moderation.escalate' AND entity_id = ?").all(id);
      expect(rows).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('refuses to settle a report that another admin has settled, and keeps the first outcome', async () => {
    const { id, noteId, actions } = await withheldNoteReport('Settled twice');
    expect((await player.agent.post(actions).send({ action: 'escalate' })).status).toBe(201);
    const url = `/api/v1/admin/moderation/reports/${id}/resolve`;
    const first = await operator.agent.post(url).send({ action: 'resolve', resolution: 'upheld', note: 'first' });
    expect(first.status).toBe(201);
    const second = await adminDm.agent.post(url).send({ action: 'resolve', resolution: 'rejected', note: 'second' });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('REPORT_ALREADY_SETTLED');

    const db = openDb();
    try {
      expect(db.prepare('SELECT resolution, resolution_note AS note, quarantined FROM moderation_reports WHERE id = ?').get(id)).toEqual({
        resolution: 'upheld',
        note: 'first',
        quarantined: 1,
      });
      // "Rejected" shows withheld content again, so a refused one must not.
      const note = db.prepare('SELECT quarantined_at AS at FROM notes WHERE id = ?').get(noteId) as { at: string | null };
      expect(note.at).not.toBeNull();
    } finally {
      db.close();
    }

    // The person who reported can still ask again, and then it can be settled again.
    expect((await player.agent.post(actions).send({ action: 'escalate' })).status).toBe(201);
    const reopened = await adminDm.agent.post(url).send({ action: 'resolve', resolution: 'rejected' });
    expect(reopened.body).toMatchObject({ status: 'resolved', resolution: 'rejected', quarantined: false });
  });

  it('keeps the notification when the reported DM moves the campaign to the trash', async () => {
    const campaign = await campaignWithComment(dm, 'Off to the trash', [[player, 'player']]);
    await report(player, campaign);
    const unread = async () => (await operator.agent.get('/api/v1/notifications/unread-count')).body.count as number;
    const before = { listed: (await alertsOf(operator)).length, unread: await unread() };
    expect((await dm.agent.delete(`/api/v1/campaigns/${campaign.id}`)).status).toBe(200);
    expect({ listed: (await alertsOf(operator)).length, unread: await unread() }).toEqual(before);

    const db = openDb();
    try {
      const row = db
        .prepare("SELECT id FROM notifications WHERE type = 'report_escalated' AND campaign_id = ? AND user_id = ?")
        .get(campaign.id, operator.id) as { id: number };
      expect((await operator.agent.post(`/api/v1/notifications/${row.id}/read`)).status).toBe(201);
      expect(await unread()).toBe(before.unread - 1);
    } finally {
      db.close();
    }
  });

  describe('when the reported DM is a server admin too', () => {
    let campaign: { id: number; commentId: number };
    let theirReportId: number;

    beforeAll(async () => {
      campaign = await campaignWithComment(adminDm, 'Run by an admin', [[player, 'player']]);
      const before = (await alertsOf(adminDm)).length;
      theirReportId = (await report(player, campaign)).id;
      expect(await alertsOf(adminDm)).toHaveLength(before);
    });

    it('their admin tools do not show it either, and the other admin gets it', async () => {
      const list = await operator.agent.get('/api/v1/admin/moderation/reports');
      expect(list.body.items.some((item: { id: number }) => item.id === theirReportId)).toBe(true);
      await operator.agent
        .post(`/api/v1/admin/moderation/reports/${theirReportId}/break-glass`)
        .send({ justification: 'Looking into a report about an admin.' });

      const own = await adminDm.agent.get('/api/v1/admin/moderation/reports');
      expect(own.status).toBe(200);
      expect(own.body.items.some((item: { id: number }) => item.id === theirReportId)).toBe(false);
      expect(own.body.total).toBe(own.body.items.length);
      const open = await adminDm.agent
        .post(`/api/v1/admin/moderation/reports/${theirReportId}/break-glass`)
        .send({ justification: 'I want to know who did this.' });
      expect(open.status).toBe(404);
      const settle = await adminDm.agent
        .post(`/api/v1/admin/moderation/reports/${theirReportId}/resolve`)
        .send({ action: 'resolve', resolution: 'rejected' });
      expect(settle.status).toBe(404);

      const db = openDb();
      let requestIds: string[];
      try {
        requestIds = (
          db
            .prepare("SELECT DISTINCT request_id AS id FROM audit_log WHERE entity_type = 'moderation_report' AND entity_id = ?")
            .all(theirReportId) as Array<{ id: string }>
        ).map((row) => row.id);
      } finally {
        db.close();
      }
      expect(requestIds.length).toBeGreaterThan(0);
      for (const url of [
        '/api/v1/admin/audit?limit=500',
        '/api/v1/admin/metrics',
        ...requestIds.map((id) => `/api/v1/admin/audit?requestId=${id}`),
      ]) {
        const res = await adminDm.agent.get(url);
        expect(res.status).toBe(200);
        const entries = (res.body.recentActivity ?? res.body) as Array<{
          actor: string;
          entityType: string | null;
          entityId: number | null;
        }>;
        const about = entries.filter(
          (entry) =>
            (entry.entityType === 'moderation_report' && entry.entityId === theirReportId) ||
            // Another admin's look at the list carries the full count.
            (entry.entityType === 'moderation_report' && entry.entityId === null && entry.actor !== String(adminDm.id)),
        );
        expect([url, about]).toEqual([url, []]);
      }
      expect(placesThatMention(await whatADmCanRead(adminDm, campaign.id)).filter((place) => !/notifications/.test(place))).toEqual([]);
    });

    it('the player is told when no other admin can look at it', async () => {
      const db = openDb();
      try {
        db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(operator.id);
        const alone = await player.agent.get(`/api/v1/campaigns/${campaign.id}/moderation/reports/${theirReportId}`);
        expect(alone.body.adminReviewAvailable).toBe(false);
      } finally {
        db.prepare('UPDATE users SET disabled = 0 WHERE id = ?').run(operator.id);
        db.close();
      }
    });
  });

  it('on start, tells admins about waiting reports they were never told about, once', async () => {
    const db = openDb();
    try {
      db.prepare("DELETE FROM notifications WHERE type = 'report_escalated'").run();
    } finally {
      db.close();
    }
    const waiting = (await operator.agent.get('/api/v1/admin/moderation/reports')).body.total as number;
    expect(waiting).toBeGreaterThan(1);
    const service = ctx.app.get(ModerationService);
    await service.onApplicationBootstrap();
    await service.onApplicationBootstrap();
    expect(await alertsOf(operator)).toHaveLength(waiting);
    // One of the waiting reports is about this admin.
    expect(await alertsOf(adminDm)).toHaveLength(waiting - 1);
  });
});
