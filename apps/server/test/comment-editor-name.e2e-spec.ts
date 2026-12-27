/**
 * A comment that somebody else edited names that person, as every other place on the page does. It used
 * to give the number of the account.
 */
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { comments } from '../src/db/schema';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

describe('the name of whoever edited a comment for its author', () => {
  let ctx: TestAppContext;
  let owner: request.Agent;
  let codm: request.Agent;
  let writer: request.Agent;
  let codmId: number;
  let campaignId: number;
  let entityId: number;
  let commentId: number;
  let token: string;

  async function account(username: string, displayName: string, role: 'dm' | 'player') {
    const agent = request.agent(ctx.app.getHttpServer());
    const password = `${username}-password-1`;
    const created = await owner.post('/api/v1/users').send({ username, password, displayName, serverRole: 'user' }).expect(201);
    await agent.post('/api/v1/auth/login').send({ username, password }).expect(201);
    await owner.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: created.body.id, role }).expect(201);
    return { agent, id: created.body.id as number };
  }

  async function mcp(name: string, args: object) {
    const res = await request(ctx.app.getHttpServer())
      .post('/mcp')
      .set('Authorization', `Bearer ${token}`)
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const message = res.body?.result ? res.body : JSON.parse(/^data: (.*)$/m.exec(res.text)![1]);
    expect(message.result.isError ?? false).toBe(false);
    return JSON.parse(message.result.content[0].text);
  }

  const read = async (id = commentId) => (await writer.get(`/api/v1/comments/${id}`).expect(200)).body;
  const write = async (body: string) =>
    (await writer.post(`/api/v1/campaigns/${campaignId}/comments`).send({ entityType: 'session', entityId, body }).expect(201)).body.id as number;
  const store = (id: number, values: Partial<typeof comments.$inferInsert>) =>
    ctx.app.get<DrizzleDb>(DB).update(comments).set(values).where(eq(comments.id, id)).run();

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    owner = request.agent(ctx.app.getHttpServer());
    await owner.post('/api/v1/auth/setup').send({ username: 'owner', password: 'owner-password-1', displayName: 'Olive' }).expect(201);
    campaignId = (await owner.post('/api/v1/campaigns').send({ name: 'Talk' }).expect(201)).body.id;
    ({ agent: codm, id: codmId } = await account('codm', 'Morgan', 'dm'));
    ({ agent: writer } = await account('writer', 'Wren', 'player'));
    entityId = (await owner.post(`/api/v1/campaigns/${campaignId}/sessions`).send({ title: 'One' }).expect(201)).body.id;
    token = (await codm.post('/api/v1/tokens').send({ name: 'Laptop', scope: 'dm', writeScope: 'direct' }).expect(201)).body.token;
    commentId = await write('Written by Wren');
  });
  afterAll(async () => {
    await closeTestApp(ctx);
  });

  it('is there in the answer to the edit, and for every reader', async () => {
    const edited = await codm.patch(`/api/v1/comments/${commentId}`).send({ body: 'Changed by Morgan' }).expect(200);
    expect(edited.body).toMatchObject({ authorName: 'Wren', editedByName: 'Morgan' });
    expect(await read()).toMatchObject({ authorName: 'Wren', editedByName: 'Morgan' });
    const page = await writer.get(`/api/v1/campaigns/${campaignId}/comments`).query({ entityType: 'session', entityId }).expect(200);
    expect(page.body.items[0].root.editedByName).toBe('Morgan');
    expect((await mcp('list_comments', { campaignId, entityType: 'session', entityId }))[0].editedByName).toBe('Morgan');
    expect((await mcp('get_comment', { commentId })).editedByName).toBe('Morgan');
  });

  it('is missing while only the author changed the comment', async () => {
    const id = await write('Mine');
    const edited = await writer.patch(`/api/v1/comments/${id}`).send({ body: 'Mine, better' }).expect(200);
    expect(edited.body.editedByName).toBeNull();
  });

  it('is the name of the person for a change over MCP too', async () => {
    const id = await write('Wren again');
    expect((await mcp('update_comment', { commentId: id, body: 'Changed by a program of Morgan' })).editedByName).toBe('Morgan');
    expect(await read(id)).toMatchObject({ editedBy: String(codmId), editedByName: 'Morgan' });
  });

  it('is there after a DM restored an older version, but not after the author did', async () => {
    const restoreOldest = async (agent: request.Agent, id: number) => {
      const revisions = (await agent.get(`/api/v1/comments/${id}/revisions`).expect(200)).body;
      await agent.post(`/api/v1/comments/${id}/revisions/${revisions.at(-1).id}/restore`).expect(201);
    };
    const id = await write('First');
    await writer.patch(`/api/v1/comments/${id}`).send({ body: 'Second' }).expect(200);
    await restoreOldest(writer, id);
    expect(await read(id)).toMatchObject({ body: 'First', editedBy: null, editedByName: null });

    await writer.patch(`/api/v1/comments/${id}`).send({ body: 'Third' }).expect(200);
    await restoreOldest(codm, id);
    const restored = await read(id);
    expect(restored).toMatchObject({ body: 'First', authorName: 'Wren', editedBy: String(codmId), editedByName: 'Morgan' });
    expect(restored.editedAt).toBe(restored.updatedAt);

    // Restoring what is already there changes no words, so it names nobody.
    const same = await write('Same');
    await writer.patch(`/api/v1/comments/${same}`).send({ body: 'Other' }).expect(200);
    await writer.patch(`/api/v1/comments/${same}`).send({ body: 'Same' }).expect(200);
    await restoreOldest(codm, same);
    expect((await read(same)).editedByName).toBeNull();
  });

  it('is left out where the stored text does not say which account it was', async () => {
    const throughToken = await write('Old change by a program');
    store(throughToken, { editedAt: '2026-01-01T00:00:00.000Z', editedBy: 'token:Old token' });
    expect((await read(throughToken)).editedByName).toBeNull();
  });

  it('is there for an edit made after an import, but not for one that came with it', async () => {
    const exported = await owner.get(`/api/v1/campaigns/${campaignId}/export?format=json`).expect(200);
    const copyId = (await owner.post('/api/v1/campaigns/import').send(exported.body).expect(201)).body.id as number;
    await owner.post(`/api/v1/campaigns/${copyId}/members`).send({ userId: codmId, role: 'dm' }).expect(201);
    const inCampaign = async (id: number, body: string) =>
      (await owner.get(`/api/v1/campaigns/${id}/export?format=json`).expect(200)).body.comments.find((c: { body: string }) => c.body === body);

    // The number that came with the import is of an account on the server it came from.
    const imported = await inCampaign(copyId, 'Changed by Morgan');
    expect(imported).toMatchObject({ editedBy: String(codmId), editedByName: null });

    const edited = await codm.patch(`/api/v1/comments/${imported.id}`).send({ body: 'Changed here' }).expect(200);
    expect(edited.body).toMatchObject({ editedBy: String(codmId), editedByName: 'Morgan' });

    // A copy on the same server keeps what is known about both kinds.
    const cloneId = (await owner.post(`/api/v1/campaigns/${copyId}/clone`).send({}).expect(201)).body.id as number;
    expect(await inCampaign(cloneId, 'Changed here')).toMatchObject({ editedByName: 'Morgan' });
    expect(await inCampaign(cloneId, 'Changed by a program of Morgan')).toMatchObject({ editedBy: String(codmId), editedByName: null });
  });

  it('follows a new name, and does not outlive the account', async () => {
    await codm.patch('/api/v1/me/preferences').send({ displayName: 'Morgana' }).expect(200);
    expect((await read()).editedByName).toBe('Morgana');
    await codm.patch('/api/v1/me/preferences').send({ displayName: '' }).expect(200);
    expect((await read()).editedByName).toBe('codm');
    await owner.delete(`/api/v1/users/${codmId}`).expect(204);
    expect((await read()).editedByName).toBe('Deleted user');
  });
});
