import type { Server } from 'node:http';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { auditLog, campaignGuestDmGrants, campaignMembers, users as accounts } from '../src/db/schema';
import { connectApp } from './connect-app';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

/**
 * Only a signed-in person may make someone a DM. A token that could do so would make an
 * account it controls a DM, sign in with it and take the decisions about the AI DM that
 * tokens are refused.
 */
const REFUSED = 'Only a person signed in to Campfire may make someone a DM. Tokens and connected apps cannot.';
const CALLERS = ['direct token', 'connected app', 'admin token', 'signed-in person'] as const;

describe('making someone a DM (e2e)', () => {
  let ctx: TestAppContext;
  let server: Server;
  let db: DrizzleDb;
  let person: ReturnType<typeof request.agent>;
  let campaignId: number;
  const headers = {} as Record<(typeof CALLERS)[number], Record<string, string>>;
  const users = {} as Record<'newcomer' | 'player' | 'codm', number>;

  const send = (who: (typeof CALLERS)[number], method: 'post' | 'patch' | 'put' | 'delete', path: string) =>
    who === 'signed-in person'
      ? person[method](`/api/v1${path}`)
      : request(server)[method](`/api/v1${path}`).set(headers[who]);
  const message = (res: request.Response) => String(res.body.error?.message ?? res.body.message);
  const tool = async (who: (typeof CALLERS)[number], name: string, args: object) => {
    const call = who === 'signed-in person' ? person.post('/mcp') : request(server).post('/mcp').set(headers[who]);
    const res = await call
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      .expect(200);
    return { isError: Boolean(res.body.result.isError), body: JSON.parse(res.body.result.content[0].text) };
  };
  const members = () => `/campaigns/${campaignId}/members`;
  const seats = async (id = campaignId) => db.select().from(campaignMembers).where(eq(campaignMembers.campaignId, id));
  const roleOf = async (userId: number) => (await seats()).find((m) => m.userId === userId)?.role;
  const memberId = async (userId: number) => (await seats()).find((m) => m.userId === userId)!.id;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0, '127.0.0.1');
    server = ctx.app.getHttpServer();
    db = ctx.app.get(DB);
    person = request.agent(server);
    await person.post('/api/v1/auth/setup').send({ username: 'the-dm', password: 'dm-password-1' }).expect(201);
    await person.patch('/api/v1/settings').send({ experimentalAiDm: true }).expect(200);
    for (const name of ['newcomer', 'player', 'codm'] as const) {
      users[name] = (await person.post('/api/v1/users').send({ username: name, password: 'user-password-1' }).expect(201)).body.id;
    }
    for (const [who, extra] of [['direct token', {}], ['admin token', { adminEnabled: true }]] as const) {
      const minted = await person.post('/api/v1/tokens').send({ name: who, scope: 'dm', writeScope: 'direct', ...extra }).expect(201);
      headers[who] = { Authorization: `Bearer ${minted.body.token}` };
    }
    // An app can only be connected with the DM role by someone who is a DM somewhere.
    await person.post('/api/v1/campaigns').send({ name: 'First' }).expect(201);
    headers['connected app'] = { Authorization: `Bearer ${await connectApp(server, person)}` };
  });

  beforeEach(async () => {
    campaignId = (await person.post('/api/v1/campaigns').send({ name: 'Who is the DM' }).expect(201)).body.id;
    await person.post(`/api/v1${members()}`).send({ userId: users.player, role: 'player' }).expect(201);
    await person.post(`/api/v1${members()}`).send({ userId: users.codm, role: 'dm' }).expect(201);
  });

  afterAll(async () => closeTestApp(ctx));

  describe.each(CALLERS)('by %s', (who) => {
    const may = who === 'signed-in person';

    /** A refusal is a 403 with the same sentence everywhere. */
    function expectRest(res: request.Response, ok: number) {
      expect([res.status, may ? '' : message(res)]).toEqual(may ? [ok, ''] : [403, REFUSED]);
    }

    it('adding a DM and promoting a member, over REST', async () => {
      expectRest(await send(who, 'post', members()).send({ userId: users.newcomer, role: 'dm' }), 201);
      expect(await roleOf(users.newcomer)).toBe(may ? 'dm' : undefined);

      expectRest(await send(who, 'patch', `${members()}/${await memberId(users.player)}`).send({ role: 'dm' }), 200);
      expect(await roleOf(users.player)).toBe(may ? 'dm' : 'player');
    });

    it('adding a DM and promoting a member, over MCP', async () => {
      for (const [name, args] of [
        ['add_member', { campaignId, userId: users.newcomer, role: 'dm' }],
        ['update_member', { campaignId, memberId: await memberId(users.player), role: 'dm' }],
      ] as const) {
        const res = await tool(who, name, args);
        expect([name, res.isError]).toEqual([name, !may]);
        if (!may) expect(res.body.error).toMatchObject({ status: 403, message: REFUSED });
      }
      expect(await roleOf(users.newcomer)).toBe(may ? 'dm' : undefined);
      expect(await roleOf(users.player)).toBe(may ? 'dm' : 'player');
    });

    it.each(['dm', 'membership_admin', 'destructive'])('lending DM authority for a while (%s)', async (scope) => {
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      expectRest(await send(who, 'post', `${members()}/grants`).send({ granteeUserId: users.player, scopes: [scope], expiresAt }), 201);
      expect((await person.get(`/api/v1${members()}/grants`).expect(200)).body).toHaveLength(may ? 1 : 0);
    });

    it('everything else about members still works', async () => {
      await send(who, 'post', members()).send({ userId: users.newcomer, role: 'viewer' }).expect(201);
      const newcomer = `${members()}/${await memberId(users.newcomer)}`;
      await send(who, 'patch', newcomer).send({ role: 'player' }).expect(200);
      await send(who, 'delete', newcomer).expect(204);
      expect((await tool(who, 'add_member', { campaignId, userId: users.newcomer, role: 'player' })).isError).toBe(false);

      // Someone who already is a DM gains nothing, so naming the role again is no promotion.
      const codm = `${members()}/${await memberId(users.codm)}`;
      await send(who, 'patch', codm).send({ role: 'dm', characterId: null }).expect(200);
      await send(who, 'patch', codm).send({ role: 'player' }).expect(200);
      expect(await roleOf(users.codm)).toBe('player');
      expectRest(await send(who, 'patch', codm).send({ role: 'dm' }), 200);

      await send(who, 'post', `/campaigns/${campaignId}/invites`).send({ role: 'player' }).expect(201);
      await send(who, 'post', `/campaigns/${campaignId}/invites`).send({ role: 'dm' }).expect(400);
      // The caller's own user is the DM of a campaign they create.
      const made = await send(who, 'post', '/campaigns').send({ name: 'My own' }).expect(201);
      expect((await seats(made.body.id)).map((m) => m.role)).toEqual(['dm']);
    });
  });

  it('a member may leave over MCP, also when the campaign is archived, but not remove others', async () => {
    const player = request.agent(server);
    await player.post('/api/v1/auth/login').send({ username: 'player', password: 'user-password-1' }).expect(201);
    const remove = async (id: number) => {
      const res = await player
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remove_member', arguments: { campaignId, memberId: id } } })
        .expect(200);
      return res.body.result.isError ? JSON.parse(res.body.result.content[0].text).error.message : 'ok';
    };
    const own = await memberId(users.player);

    expect(await remove(await memberId(users.codm))).toBe('Requires campaign permission: membership_admin');
    await person.patch(`/api/v1/campaigns/${campaignId}`).send({ status: 'completed' }).expect(200);
    expect(await remove(own)).toBe('ok');
    expect((await seats()).map((m) => m.userId)).not.toContain(users.player);
    expect(await roleOf(users.codm)).toBe('dm');
    // Someone who has left cannot reach the campaign's members any more.
    expect(await remove(await memberId(users.codm))).toBe('Not a member of this campaign');

    // The protected owner cannot leave, over MCP as over REST.
    const owner = (await seats()).find((m) => m.primaryOwner)!;
    const refused = await tool('signed-in person', 'remove_member', { campaignId, memberId: owner.id });
    expect(refused.body.error).toMatchObject({ status: 409, message: expect.stringContaining('before leaving') });
  });

  it('a token cannot steer the AI DM through an account it invited', async () => {
    const invite = await send('direct token', 'post', `/campaigns/${campaignId}/invites`).send({ role: 'player' }).expect(201);
    const puppet = request.agent(server);
    await puppet.post(`/api/v1/invites/${invite.body.code}/accept`).send({ username: 'puppet', password: 'puppet-password-1' }).expect(201);
    const seat = (await seats()).find((m) => ![users.player, users.codm].includes(m.userId) && m.role === 'player')!;

    const promoted = await send('direct token', 'patch', `${members()}/${seat.id}`).send({ role: 'dm' });
    expect([promoted.status, message(promoted)]).toEqual([403, REFUSED]);
    await puppet.put(`/api/v1/campaigns/${campaignId}/ai-dm`).send({ mode: 'co_dm' }).expect(403);

    // The same account can do it once a person has made it a DM.
    await person.patch(`/api/v1${members()}/${seat.id}`).send({ role: 'dm' }).expect(200);
    await puppet.put(`/api/v1/campaigns/${campaignId}/ai-dm`).send({ mode: 'co_dm' }).expect(200);
  });

  describe.each(['admin token', 'signed-in person'] as const)('admin routes, by %s', (who) => {
    const may = who === 'signed-in person';
    const expectOutcome = (res: request.Response, ok: number) =>
      expect([res.status, may ? '' : message(res)]).toEqual(may ? [ok, ''] : [403, REFUSED]);

    it.each(['REST', 'MCP'])('repairing a campaign without a DM over %s', async (surface) => {
      await db.delete(campaignMembers).where(and(eq(campaignMembers.campaignId, campaignId), eq(campaignMembers.role, 'dm')));
      const args = { campaignId, userId: users.player };
      if (surface === 'REST') {
        expectOutcome(await send(who, 'post', '/admin/membership-integrity/repair-dm').send(args), 201);
      } else {
        const res = await tool(who, 'repair_campaign_dm', args);
        expect(res.isError).toBe(!may);
        if (!may) expect(res.body.error).toMatchObject({ status: 403, message: REFUSED });
      }
      expect(await roleOf(users.player)).toBe(may ? 'dm' : 'player');
    });

    it('importing a roster', async () => {
      const run = async (rows: object[]) => {
        const preview = await send(who, 'post', '/admin/roster-import')
          .send({ dryRun: true, format: 'json', content: JSON.stringify(rows) })
          .expect(201);
        return send(who, 'post', '/admin/roster-import').send({
          dryRun: false,
          format: 'json',
          content: '[]',
          batchId: preview.body.batchId,
          rows: preview.body.commitRows,
        });
      };
      const fresh = `import-${campaignId}`;
      expectOutcome(await run([{ username: fresh, campaignId, role: 'viewer' }, { username: 'player', campaignId, role: 'dm' }]), 201);
      expect(await roleOf(users.player)).toBe(may ? 'dm' : 'player');
      // One refused row undoes the whole batch, the new account included.
      expect((await person.get('/api/v1/users').expect(200)).body.some((u: { username: string }) => u.username === fresh)).toBe(may);
      expectOutcome(await run([{ username: `${fresh}-dm`, campaignId, role: 'dm' }]), 201);

      // Players and viewers can be imported, and a DM's row may be touched without a promotion.
      const allowed = await run([
        { username: `${fresh}-b`, campaignId, role: 'viewer' },
        { username: 'codm', displayName: `Co ${campaignId}`, campaignId, role: 'dm' },
      ]);
      expect(allowed.status).toBe(201);
    });

    it('reassigning the owner of campaigns', async () => {
      const other = (await person.post('/api/v1/campaigns').send({ name: 'Other' }).expect(201)).body.id as number;
      const bulk = (campaignIds: number[], dryRun: boolean) =>
        send(who, 'post', '/admin/campaigns/bulk').send({ operation: 'reassign_owner', campaignIds, toUserId: users.codm, dryRun });
      const before = await seats();

      // The co-DM is no member of the other campaign: nothing changes in either one.
      expectOutcome(await bulk([campaignId, other], true), 201);
      expect(await seats()).toEqual(before);
      if (!may) {
        expectOutcome(await bulk([campaignId, other], false), 201);
        expect(await seats()).toEqual(before);
        expect(await seats(other)).toHaveLength(1);
      }

      // Handing it to someone who already is a DM gives nobody the role.
      const moved = await bulk([campaignId], false);
      expect([moved.status, moved.body.applied]).toEqual([201, 1]);
      expect((await seats()).find((m) => m.primaryOwner)?.userId).toBe(users.codm);
    });
  });

  describe('DM authority lent for a while', () => {
    let guest: number;
    let guestSession: ReturnType<typeof request.agent>;
    const grants = () =>
      db.select().from(campaignGuestDmGrants).where(eq(campaignGuestDmGrants.granteeUserId, guest)).orderBy(campaignGuestDmGrants.id);
    /** The three places that decide it: the campaign, /me, and being a DM anywhere. */
    const authority = async () => {
      const seat = await memberId(guest);
      const promoted = await guestSession.patch(`/api/v1${members()}/${seat}`).send({ role: 'dm' });
      const me = await guestSession.get('/api/v1/me').expect(200);
      const lookup = await guestSession.get('/api/v1/users/lookup?query=player');
      return {
        promoted: promoted.status,
        me: me.body.memberships.find((m: { campaignId: number }) => m.campaignId === campaignId).role,
        lookup: lookup.status,
      };
    };
    const NONE = { promoted: 403, me: 'viewer', lookup: 403 };
    const addBack = () => send('direct token', 'post', members()).send({ userId: guest, role: 'viewer' }).expect(201);
    const end: Record<string, () => Promise<unknown>> = {
      'removed over REST': async () => send('direct token', 'delete', `${members()}/${await memberId(guest)}`).expect(204),
      'removed over MCP': async () =>
        expect((await tool('direct token', 'remove_member', { campaignId, memberId: await memberId(guest) })).isError).toBe(false),
      left: async () => guestSession.delete(`/api/v1${members()}/${await memberId(guest)}`).expect(204),
    };
    const comeBack: Record<string, () => Promise<unknown>> = {
      'added over REST': addBack,
      'added over MCP': async () =>
        expect((await tool('direct token', 'add_member', { campaignId, userId: guest, role: 'viewer' })).isError).toBe(false),
      'its invite link': async () => {
        const invite = await send('direct token', 'post', `/campaigns/${campaignId}/invites`).send({ role: 'viewer' }).expect(201);
        await guestSession.post(`/api/v1/invites/${invite.body.code}/join`).send({}).expect(201);
      },
      'a roster import': async () => {
        const row = { username: `guest-${campaignId}`, campaignId, role: 'viewer' };
        const preview = await send('admin token', 'post', '/admin/roster-import')
          .send({ dryRun: true, format: 'json', content: JSON.stringify([row]) })
          .expect(201);
        await send('admin token', 'post', '/admin/roster-import')
          .send({ dryRun: false, format: 'json', content: '[]', batchId: preview.body.batchId, rows: preview.body.commitRows })
          .expect(201);
      },
    };

    beforeEach(async () => {
      const login = { username: `guest-${campaignId}`, password: 'user-password-1' };
      guest = (await person.post('/api/v1/users').send(login).expect(201)).body.id;
      guestSession = request.agent(server);
      await guestSession.post('/api/v1/auth/login').send(login).expect((res) => expect(res.status).toBeLessThan(300));
      await person.post(`/api/v1${members()}`).send({ userId: guest, role: 'viewer' }).expect(201);
      // One that runs and one that has yet to start.
      for (const startsIn of [0, 1_800_000]) {
        await person
          .post(`/api/v1${members()}/grants`)
          .send({
            granteeUserId: guest,
            scopes: ['dm', 'membership_admin'],
            ...(startsIn ? { startsAt: new Date(Date.now() + startsIn).toISOString() } : {}),
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          })
          .expect(201);
      }
    });

    it.each([
      ['removed over REST', 'added over REST'],
      ['removed over MCP', 'added over MCP'],
      ['left', 'its invite link'],
      ['removed over REST', 'a roster import'],
    ])('ends with the seat: %s, back by %s', async (gone, back) => {
      await end[gone]();
      expect((await grants()).map((g) => g.revokedAt !== null)).toEqual([true, true]);
      const audited = await db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.campaignId, campaignId), eq(auditLog.action, 'guest_dm_grant.revoke')))
        .orderBy(auditLog.entityId);
      expect(audited.map((a) => a.entityId)).toEqual((await grants()).map((g) => g.id));
      expect(audited.map((a) => a.detail)).toEqual(
        Array(2).fill(JSON.stringify({ granteeUserId: guest, reason: gone === 'left' ? 'member_left' : 'member_removed' })),
      );

      await comeBack[back]();
      expect(await authority()).toEqual(NONE);
    });

    it('stays away when the seat had ended before grants were revoked with it', async () => {
      // What earlier versions left behind: no seat, and a grant that is still open.
      await db.delete(campaignMembers).where(eq(campaignMembers.userId, guest));
      await addBack();
      expect((await grants()).map((g) => g.revokedAt)).toEqual([null, null]);
      expect(await authority()).toEqual(NONE);

      // A person may lend again.
      await person
        .post(`/api/v1${members()}/grants`)
        .send({ granteeUserId: guest, expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
        .expect(201);
      expect(await authority()).toEqual({ promoted: 403, me: 'dm', lookup: 200 });
    });

    it.each([true, false])('ends when the account is disabled (grant revoked by then: %s)', async (current) => {
      if (current) {
        await send('admin token', 'patch', `/users/${guest}`).send({ disabled: true }).expect(200);
        expect((await grants()).map((g) => g.revokedAt !== null)).toEqual([true, true]);
      } else {
        await db.update(accounts).set({ disabled: true }).where(eq(accounts.id, guest));
      }
      await send('admin token', 'patch', `/users/${guest}`).send({ disabled: false }).expect(200);
      expect(await authority()).toEqual(NONE);
    });

    it('is recorded as ended when the account is deleted', async () => {
      const ids = (await grants()).map((g) => g.id);
      await send('admin token', 'delete', `/users/${guest}`).expect(204);
      const audited = await db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.campaignId, campaignId), eq(auditLog.action, 'guest_dm_grant.revoke')))
        .orderBy(auditLog.entityId);
      expect(audited.map((a) => a.entityId)).toEqual(ids);
    });

    it('stays with a member who keeps the seat', async () => {
      await send('direct token', 'patch', `${members()}/${await memberId(guest)}`).send({ role: 'player' }).expect(200);
      await send('admin token', 'patch', `/users/${guest}`).send({ displayName: 'Guest', disabled: false }).expect(200);
      await send('direct token', 'delete', `/campaigns/${campaignId}`).expect((res) => expect(res.status).toBeLessThan(300));
      await send('direct token', 'post', `/campaigns/${campaignId}/restore`).expect((res) => expect(res.status).toBeLessThan(300));
      expect(await authority()).toEqual({ promoted: 200, me: 'dm', lookup: 200 });
    });
  });

  it('lent DM authority reaches over MCP only as far as its scopes say, as over REST', async () => {
    const login = { username: `lent-${campaignId}`, password: 'user-password-1' };
    const guest = (await person.post('/api/v1/users').send(login).expect(201)).body.id;
    await person.post(`/api/v1${members()}`).send({ userId: guest, role: 'player' }).expect(201);
    const lend = (scopes: string[]) =>
      person
        .post(`/api/v1${members()}/grants`)
        .send({ granteeUserId: guest, scopes, expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
        .expect(201);
    await lend(['dm']);
    const session = request.agent(server);
    await session.post('/api/v1/auth/login').send(login).expect((res) => expect(res.status).toBeLessThan(300));
    const minted = await session.post('/api/v1/tokens').send({ name: 'lent', scope: 'dm', writeScope: 'direct' }).expect(201);
    const mcp = async (name: string, args: object): Promise<string> => {
      const res = await request(server)
        .post('/mcp')
        .set({ Authorization: `Bearer ${minted.body.token}`, Accept: 'application/json, text/event-stream' })
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { campaignId, ...args } } })
        .expect(200);
      return res.body.result.isError ? JSON.parse(res.body.result.content[0].text).error.message : 'ok';
    };
    const [codm, player] = [await memberId(users.codm), await memberId(users.player)];
    const membership: Array<[string, object]> = [
      ['add_member', { userId: users.newcomer, role: 'viewer' }],
      ['update_member', { memberId: codm, role: 'player' }],
      ['remove_member', { memberId: player }],
    ];
    const lifecycle: Array<[string, object]> = [
      ['update_campaign_status', { status: 'paused' }],
      ['update_campaign', { status: 'active' }],
      ['delete_campaign', {}],
      ['restore_campaign', {}],
    ];
    const before = await seats();

    for (const [name, args] of membership) expect([name, await mcp(name, args)]).toEqual([name, 'Requires campaign permission: membership_admin']);
    for (const [name, args] of lifecycle) expect([name, await mcp(name, args)]).toEqual([name, 'Requires campaign permission: destructive']);
    expect(await seats()).toEqual(before);
    expect((await person.get(`/api/v1/campaigns/${campaignId}`).expect(200)).body.status).toBe('active');
    // Running the game is what it was lent for.
    expect(await mcp('update_campaign_status', { dangerLevel: 'high' })).toBe('ok');
    expect(await mcp('update_campaign', { description: 'Tonight with a guest.' })).toBe('ok');

    await lend(['dm', 'membership_admin', 'destructive']);
    for (const [name, args] of [...membership, ...lifecycle]) expect([name, await mcp(name, args)]).toEqual([name, 'ok']);
  });

  it('a token cannot enable the disabled account of a DM', async () => {
    const enable = (who: (typeof CALLERS)[number]) => send(who, 'patch', `/users/${users.codm}`).send({ disabled: false });
    await person.patch(`/api/v1/users/${users.codm}`).send({ disabled: true }).expect(200);
    const refused = await enable('admin token');
    expect([refused.status, message(refused)]).toEqual([403, REFUSED]);
    await enable('signed-in person').expect(200);
  });
});
