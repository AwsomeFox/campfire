import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { ModulesContainer } from '@nestjs/core';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { createAiEvalHarness, type AiEvalHarness } from './ai-eval-harness';
import { hashPortable } from '../src/modules/campaign-modules/module-content';
import { connectApp } from './connect-app';

/**
 * Where the AI runs the game and a DM approves every change, an app or token with DM rights and
 * direct write may only send suggestions. The first half calls EVERY changing route and EVERY
 * changing MCP tool, read from the running server, and compares the database before and after.
 * A route added later is refused by itself, or fails here until it is put in one of the lists.
 */
type Json = Record<string, unknown>;
type Person = ReturnType<typeof request.agent>;
type Route = { key: string; method: 'post' | 'put' | 'patch' | 'delete'; path: string; body: Json };

const REFUSED = /the AI runs the game and a DM approves every change, so apps and tokens can only send suggestions/;

/** Files a suggestion instead of changing anything. */
const SUGGESTED = new Set([
  ...['characters', 'locations', 'npcs', 'quests', 'sessions'].flatMap((kind) => [
    `POST /campaigns/:campaignId/${kind}`,
    `PATCH /${kind}/:id`,
    `DELETE /${kind}/:id`,
  ]),
  'POST /campaigns/:campaignId/homebrew',
  'PATCH /campaigns/:campaignId/homebrew/:id',
]);

/** A person's own things, and suggestions they already sent. No game change, so they keep working. */
const OWN = new Set([
  'POST /campaigns/:campaignId/notes', // private or for the DMs; notes players read are refused, see below
  'PATCH /notes/:id',
  'DELETE /notes/:id',
  'POST /notes/:id/restore',
  'POST /campaigns/:campaignId/inbox',
  'PUT /schedule/:id/rsvp',
  'PATCH /proposals/:id',
  'POST /proposals/:id/withdraw',
  'POST /campaigns/:campaignId/catch-up/mark',
  'PUT /campaigns/:campaignId/comments/thread-state',
  'POST /campaigns/:campaignId/comments/thread-state/read',
  'PATCH /campaigns/:campaignId/members/me/ai-consent',
  'PUT /campaigns/:campaignId/session-zero/support-preferences/me',
  'DELETE /campaigns/:campaignId/session-zero/support-preferences/me',
  'POST /campaigns/:campaignId/session-zero/consent',
  'POST /campaigns/:campaignId/session-zero/boundaries',
  'DELETE /campaigns/:campaignId/session-zero/boundaries/:id',
  'POST /campaigns/:campaignId/session-zero/guardian-consents',
  'POST /campaigns/:campaignId/safety/hold', // raising a safety pause, never lifting it
  'POST /campaigns/:campaignId/safety/blocks',
  'POST /campaigns/:campaignId/safety/mutes',
  'DELETE /campaigns/:campaignId/safety/controls/:controlId',
  'POST /campaigns/:campaignId/moderation/reports',
]);

/** Only looks something up. At most the audit log notes it. */
const LOOKUP = new Set([
  'POST /campaigns/:campaignId/maps/generate/preview',
  'POST /campaigns/:campaignId/ai-maps/readiness',
  'POST /campaigns/:campaignId/ai-portraits/readiness',
  'POST /campaigns/:id/ai-dm/rules-lookup',
  'POST /campaigns/:campaignId/encounters/generate',
  'POST /campaigns/:campaignId/encounters/preview',
  'POST /campaigns/:campaignId/homebrew/import/preview',
  'POST /campaigns/:campaignId/modules/:installId/update/preview',
]);

/** Not about one campaign: the server, accounts, sign-in, a person's bell and bookmarks, new campaigns and copies. */
const NOT_A_CAMPAIGN = [
  /^\w+ \/(admin|auth|backup|me|module-updates|notifications|oauth|rules|settings|tokens|users|mcp)(\/|$)/,
  /^POST \/campaigns(\/import.*|\/creation-requests.*|\/:id\/clone)?$/,
  /^\w+ \/organized-play\/(venues|rooms|templates|conflicts)(\/:id(\/rooms)?)?$/,
  /^POST \/(invites\/:code\/(accept|decline|join)|cast\/:token\/exit)$/,
];

/** The same three kinds among the MCP tools. */
const SUGGESTING_TOOLS = new Set([
  'create_quest', 'update_quest', 'delete_quest', 'set_quest_status', 'upsert_npc', 'delete_npc', 'upsert_location', 'delete_location',
  'add_session_recap', 'update_session', 'delete_session', 'upsert_character', 'delete_character',
  'create_campaign_homebrew', 'update_campaign_homebrew',
]);
const OWN_TOOLS = new Set([
  'add_note', 'update_note', 'delete_note', 'restore_note', 'submit_inbox_item', 'set_rsvp', 'revise_proposal', 'withdraw_proposal',
  'set_my_support_preference', 'delete_my_support_preference', 'list_notifications', 'get_unread_notification_count',
  'set_notification_preferences', 'mark_notification_read', 'mark_notification_unread', 'mark_notifications_read',
  'mark_notifications_unread', 'mark_all_notifications_read',
]);
const NOT_A_CAMPAIGN_TOOLS = new Set(['create_campaign', 'join_invite', 'install_rule_pack', 'uninstall_rule_pack']);

/** What a suggestion may write: itself, the audit log, and a line in the DMs' bell. */
const SUGGESTION_TABLES = ['proposals', 'audit_log', 'notifications'];

/** Values that the JSON Schema does not spell out. */
const DAY = { startDate: '2027-01-01', startTime: '20:00', timezone: 'UTC', freq: 'weekly' };
const BODY: Record<string, Json> = {
  'POST /campaigns/:campaignId/roll': { expr: '1d20' },
  'POST /encounters/:id/combatants/:cid/resources': { key: 'x' },
  'POST /campaigns/:campaignId/characters/import-ddb': { ddbId: '1' },
  'POST /characters/:id/conditions/level': { level: 1 },
  'PATCH /sessions/:sessionId/shares/:shareId': { label: 'x' },
  'POST /campaigns/:campaignId/schedule': { scheduledAt: '2027-01-01T20:00:00.000Z' },
  'POST /organized-play/templates/:id/apply': { startDate: DAY.startDate },
  'POST /campaigns/:campaignId/series': DAY,
  'POST /campaigns/:id/ai-dm/vote': { kind: 'pause' },
  'POST /campaigns/:campaignId/homebrew/import/preview': { entries: [{ slug: 'y', name: 'Rule', type: 'spell' }] },
};
const ARGS: Record<string, Json> = {
  declare_aoe_template: { shape: 'circle', x: 1, y: 1, sizeFt: 5 },
  upsert_npc: { name: 'x' },
  upsert_faction: { name: 'x' },
  upsert_location: { name: 'x' },
  upsert_character: { name: 'x' },
  update_character_hp: { delta: -1 },
  roll_dice: { expr: '1d20' },
  adjust_treasury: { delta: { gp: 1 } },
  schedule_session: { scheduledAt: '2027-01-01T20:00:00.000Z' },
  set_rsvp: { status: 'yes' },
};

const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const FACTION = { name: 'Guild' };
const MODULE = {
  manifest: {
    moduleId: '3f7f0a4e-2b31-4c5b-9a4d-0d1e2f3a4b5c', name: 'Module', version: '1.0.0', description: '', authors: [{ name: 'A' }], license: 'CC0',
    sourceUrl: 'https://example.com', compatibility: { campfire: '*', ruleSystems: [] }, dependencies: [], publishedAt: '2026-01-01T00:00:00.000Z',
    artifacts: [{ kind: 'faction', key: 'guild', name: 'Guild', contentHash: hashPortable('faction', FACTION) }],
  },
  artifacts: [{ kind: 'faction', key: 'guild', data: FACTION }],
};

/** Which of the prepared things an argument of an MCP tool names. */
const ID_OF: Record<string, string> = {
  campaignId: 'campaign', questId: 'quests', characterId: 'characters', sessionId: 'sessions', encounterId: 'encounters', arcId: 'arcs',
  beatId: 'beats', scheduleId: 'schedule', attachmentId: 'attachments', npcId: 'npcs', locationId: 'locations', factionId: 'factions',
  noteId: 'notes', commentId: 'comments', itemId: 'inventory', eventId: 'timeline', entryId: 'homebrew', libraryMonsterId: 'library',
  requestId: 'check-requests',
};

/** The smallest value a JSON Schema accepts, as far as the schema says. */
function sample(schema: Json): unknown {
  const s = schema as { const?: unknown; enum?: unknown[]; type?: string | string[]; format?: string; pattern?: string } & Record<string, never>;
  if (s.const !== undefined) return s.const;
  if (s.enum) return s.enum[0];
  const options = (s.anyOf ?? s.oneOf ?? s.allOf) as Json[] | undefined;
  if (options && !s.properties) return sample(options[0]);
  switch (Array.isArray(s.type) ? s.type[0] : s.type) {
    case 'object': {
      const properties = (s.properties ?? {}) as Record<string, Json>;
      return Object.fromEntries(((s.required ?? []) as string[]).map((key) => [key, sample(properties[key])]));
    }
    case 'array':
      return [sample((s.items ?? {}) as Json)];
    case 'string':
      if (s.format === 'date-time') return '2027-01-01T20:00:00.000Z';
      if (s.format === 'uuid') return '11111111-1111-4111-8111-111111111111';
      if (s.format === 'uri') return 'https://example.com';
      if (s.format === 'email') return 'a@example.com';
      return 'x'.repeat(Math.max(1, Number(s.minLength ?? 1)));
    case 'integer':
    case 'number':
      return Math.max(1, Number(s.minimum ?? 1));
    case 'boolean':
      return true;
    default:
      return {};
  }
}

describe('apps and tokens where a DM approves every change of the AI (e2e)', () => {
  const legacy = process.env.LEGACY_FEATURES_ENABLED;
  let h: AiEvalHarness;
  let person: Person;
  let token: { Authorization: string };
  let campaignId: number;
  let ids: Record<string, number>;

  const api = (path: string) => `/api/v1${path}`;
  const text = (res: request.Response) => String(res.body?.error?.message ?? res.body?.message ?? '');

  async function make(path: string, body: Json): Promise<number> {
    const res = await person.post(api(path)).send(body);
    if (res.status !== 201) throw new Error(`${path}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.id as number;
  }

  /** Every table but the tokens themselves, whose last use is noted. Returns what changed since the last call. */
  let before: Record<string, string> = {};
  function changedTables(): string[] {
    const db = h.ctx.app.get<DrizzleDb>(DB);
    const tables = db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('api_tokens', 'sqlite_sequence')`);
    const now = Object.fromEntries(tables.map(({ name }) => [name, JSON.stringify(db.all(sql.raw(`SELECT * FROM "${name}"`)))]));
    const changed = Object.keys(now).filter((name) => now[name] !== before[name]);
    before = now;
    return changed;
  }

  async function callTool(name: string, args: Json, headers: Record<string, string> = token) {
    const res = await request(h.server)
      .post('/mcp')
      .set({ ...headers, Accept: 'application/json, text/event-stream' })
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      .expect(200);
    const body = JSON.parse(res.body.result.content[0].text) as { error?: { status: number; message: string }; proposal?: Json } & Json;
    return { isError: res.body.result.isError === true, body };
  }

  beforeAll(async () => {
    process.env.LEGACY_FEATURES_ENABLED = '1';
    h = await createAiEvalHarness();
    await h.enableExperimental();
    person = request.agent(h.server);
    await person.post(api('/auth/setup')).send({ username: 'owner-dm', password: 'dm-password-1' }).expect(201);
    const minted = await person.post(api('/tokens')).send({ name: 'my script', scope: 'dm', writeScope: 'direct', adminEnabled: true }).expect(201);
    token = { Authorization: `Bearer ${minted.body.token}` };

    campaignId = await make('/campaigns', { name: 'Approved' });
    const c = `/campaigns/${campaignId}`;
    const quests = await make(`${c}/quests`, { title: 'Quest' });
    const characters = await make(`${c}/characters`, { name: 'Mira', hpMax: 20, hpCurrent: 20 });
    const sessions = await make(`${c}/sessions`, { title: 'One', recap: 'Text' });
    const encounters = await make(`${c}/encounters`, { name: 'Fight' });
    const arcs = await make(`${c}/arcs`, { title: 'Arc' });
    const beats = await make(`/arcs/${arcs}/beats`, { title: 'Beat' });
    const schedule = await make(`${c}/schedule`, { scheduledAt: '2027-01-01T20:00:00.000Z' });
    const picture = await person
      .post(api(`${c}/attachments`))
      .field('kind', 'image')
      .attach('file', PICTURE, 'a.png');
    ids = {
      campaign: campaignId,
      quests, characters, sessions, encounters, arcs, beats, schedule,
      'organized-play': schedule,
      attachments: picture.body.id,
      npcs: await make(`${c}/npcs`, { name: 'Npc' }),
      locations: await make(`${c}/locations`, { name: 'Place' }),
      factions: await make(`${c}/factions`, { name: 'Faction' }),
      notes: await make(`${c}/notes`, { body: 'Mine' }),
      comments: await make(`${c}/comments`, { entityType: 'quest', entityId: quests, body: 'Hello' }),
      inventory: await make(`${c}/inventory`, { ownerType: 'party', name: 'Rope' }),
      timeline: await make(`${c}/timeline`, { title: 'Event', inWorldDate: 'Day 1' }),
      homebrew: await make(`${c}/homebrew`, { slug: 'x', name: 'Rule', type: 'spell' }),
      library: await make(`${c}/library/monsters`, { name: 'Brute', statblock: { ac: 12, hp: 10 } }),
      'check-requests': (await person.post(api(`${c}/check-requests`)).send({ characterIds: [characters], checkId: 'save:DEX' }).expect(201)).body[0].id,
    };
    BODY['POST /campaigns/:campaignId/modules/:installId/update/preview'] = { package: MODULE };
    ids.install = (await person.post(api(`${c}/modules`)).send({ package: MODULE }).expect(201)).body.id;
    await person.put(api(`${c}/ai-provider`)).send({ providerType: 'mock', model: 'mock-1', apiKey: 'not-a-key' }).expect(200);
    await person.put(api(`${c}/ai-dm`)).send({ mode: 'driver', tokenBudget: 100_000 }).expect(200);
    changedTables();
  }, 120_000);

  afterAll(async () => {
    if (legacy === undefined) delete process.env.LEGACY_FEATURES_ENABLED;
    else process.env.LEGACY_FEATURES_ENABLED = legacy;
    await h.close();
  });

  function changingRoutes() {
    const routes: Route[] = [];
    for (const { controllers } of h.ctx.app.get(ModulesContainer).values()) {
      for (const { metatype } of controllers.values()) {
        const ctor = metatype as unknown as { prototype: Record<string, object> };
        for (const name of Object.getOwnPropertyNames(ctor.prototype)) {
          const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, ctor.prototype[name]) as number];
          if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) continue;
          const path = `/${Reflect.getMetadata(PATH_METADATA, ctor)}/${Reflect.getMetadata(PATH_METADATA, ctor.prototype[name])}`
            .replace(/\/+/g, '/')
            .replace(/\/$/, '');
          const args = Object.entries((Reflect.getMetadata(ROUTE_ARGS_METADATA, ctor, name) ?? {}) as Record<string, { index: number }>);
          const index = args.find(([key]) => key.startsWith(`${RouteParamtypes.BODY}:`))?.[1].index;
          const types = Reflect.getMetadata('design:paramtypes', ctor.prototype, name) as { schema?: Parameters<typeof zodToJsonSchema>[0] }[];
          const schema = index === undefined ? undefined : types[index]?.schema;
          const body = schema ? (sample(zodToJsonSchema(schema, { $refStrategy: 'none' }) as Json) as Json) : {};
          routes.push({ key: `${method} ${path}`, method: method.toLowerCase() as 'post', path, body });
        }
      }
    }
    return routes;
  }

  const isRefused = (body: unknown, changed: string[]) => REFUSED.test(JSON.stringify(body)) && !changed.length;
  const isSuggested = (changed: string[]) => changed.includes('proposals') && changed.every((name) => SUGGESTION_TABLES.includes(name));

  function call({ key, method, path, body }: Route) {
    const kind = path.split('/')[1];
    const url = path
      .replace(/^\/campaigns\/:\w+/, `/campaigns/${campaignId}`)
      .replace('homebrew/:id', `homebrew/${ids.homebrew}`)
      .replace(':installId', String(ids.install))
      .replace(':entityType/:entityId', `quest/${ids.quests}`)
      .replace(':state', 'overridden')
      .replace(/:\w+/, String(ids[kind] ?? 1))
      .replace(/:\w+/g, '1');
    const sent = { ...body, ...BODY[key] };
    if ('campaignId' in sent) sent.campaignId = campaignId;
    const req = request(h.server)[method](api(url)).set(token);
    if (key.endsWith('/attachments')) return req.field('kind', 'image').attach('file', PICTURE, 'a.png');
    if (key.endsWith('/maps/import')) return req.field('title', 'x').field('author', 'x').attach('file', PICTURE, 'a.png');
    return req.send(sent);
  }

  it('no changing route changes the game: it is refused, or sends a suggestion', async () => {
    const wrong: string[] = [];
    const seen = new Set<string>();
    for (const route of changingRoutes()) {
      const { key } = route;
      seen.add(key);
      if (OWN.has(key) || NOT_A_CAMPAIGN.some((pattern) => pattern.test(key))) continue;
      const res = await call(route);
      const changed = changedTables();
      const good = SUGGESTED.has(key)
        ? res.status < 300 && isSuggested(changed)
        : LOOKUP.has(key)
          ? res.status < 300 && changed.every((name) => name === 'audit_log')
          : isRefused(res.body, changed);
      if (!good) wrong.push(`${key} ${res.status} [${changed}] ${JSON.stringify(res.body).slice(0, 300)}`);
    }
    expect(wrong).toEqual([]);
    expect([...SUGGESTED, ...OWN, ...LOOKUP].filter((key) => !seen.has(key))).toEqual([]);
    expect(seen.size).toBeGreaterThan(300);
  }, 120_000);

  it('no changing MCP tool changes the game either', async () => {
    const list = await request(h.server)
      .post('/mcp')
      .set({ ...token, Accept: 'application/json, text/event-stream' })
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const wrong: string[] = [];
    const seen = new Set<string>();
    const tools = list.body.result.tools as { name: string; inputSchema: Json; annotations: { readOnlyHint?: boolean } }[];
    for (const { name, inputSchema, annotations } of tools) {
      if (annotations.readOnlyHint) continue;
      seen.add(name);
      if (OWN_TOOLS.has(name) || NOT_A_CAMPAIGN_TOOLS.has(name)) continue;
      const args: Json = { ...(sample(inputSchema) as Json), ...ARGS[name] };
      for (const key of Object.keys(args)) if (ID_OF[key]) args[key] = ids[ID_OF[key]];
      const res = await callTool(name, args);
      const changed = changedTables();
      // Making someone a DM was for signed-in people only already.
      const good = SUGGESTING_TOOLS.has(name) ? !res.isError && isSuggested(changed) : name === 'repair_campaign_dm' ? res.isError && !changed.length : isRefused(res.body, changed);
      if (!good) wrong.push(`${name} [${changed}] ${JSON.stringify(res.body).slice(0, 300)}`);
    }
    expect(wrong).toEqual([]);
    expect([...SUGGESTING_TOOLS, ...OWN_TOOLS, ...NOT_A_CAMPAIGN_TOOLS].filter((name) => !seen.has(name))).toEqual([]);
    expect(seen.size).toBeGreaterThan(150);
  }, 120_000);

  describe('what stays open, and to whom the limit applies', () => {
    const c = (path = '') => api(`/campaigns/${campaignId}${path}`);
    const as = (headers: Record<string, string>) => {
      const http = request(h.server);
      return {
        get: (path: string) => http.get(path).set(headers),
        post: (path: string, body: Json = {}) => http.post(path).set(headers).send(body),
        put: (path: string, body: Json = {}) => http.put(path).set(headers).send(body),
        patch: (path: string, body: Json = {}) => http.patch(path).set(headers).send(body),
        delete: (path: string) => http.delete(path).set(headers),
      };
    };
    const refused = (res: request.Response) => expect([res.status, text(res)]).toEqual([403, expect.stringMatching(REFUSED)]);
    const approval = (enabled: boolean) => person.post(c('/ai-dm/collaborative')).send({ enabled }).expect(200);
    const hp = async () => (await person.get(api(`/characters/${ids.characters}`)).expect(200)).body.hpCurrent as number;

    it("a person's own things keep working", async () => {
      const script = as(token);
      const note = (await script.post(c('/notes'), { body: 'Mine', visibility: 'private' }).expect(201)).body.id as number;
      await script.patch(api(`/notes/${note}`), { body: 'Still mine', visibility: 'dm_shared' }).expect(200);
      await script.delete(api(`/notes/${note}`)).expect(200);
      await script.post(api(`/notes/${note}/restore`)).expect(201);
      const [revision] = (await script.get(api(`/revisions/note/${note}`)).expect(200)).body;
      await script.post(api(`/revisions/note/${note}/${revision.id}/restore`)).expect(201);
      await script.post(c('/inbox'), { body: 'For the DM' }).expect(201);
      await script.put(api(`/schedule/${ids.schedule}/rsvp`), { status: 'yes' }).expect(200);
      await script.put(api(`/notifications/preferences/${campaignId}`), { categories: { quests: 'muted' } }).expect(200);
      await script.post(api('/notifications/read-all')).expect(201);
      await script.put(c('/comments/thread-state'), { entityType: 'quest', entityId: ids.quests, muted: true }).expect(200);
      await script.patch(c('/members/me/ai-consent'), { aiExternalUseConsent: true }).expect(200);
      for (const [name, args] of [
        ['add_note', { campaignId, body: 'Mine' }],
        ['submit_inbox_item', { campaignId, body: 'For the DM' }],
        ['set_rsvp', { scheduleId: ids.schedule, status: 'maybe' }],
        ['set_notification_preferences', { campaignId, categories: { quests: 'immediate' } }],
      ] as const) {
        const res = await callTool(name, args);
        expect([name, res.isError, res.body.error]).toEqual([name, false, undefined]);
      }
    });

    it('a note that players read is not one of them', async () => {
      const script = as(token);
      refused(await script.post(c('/notes'), { body: 'The king is dead', visibility: 'party_shared' }));
      const mine = (await script.post(c('/notes'), { body: 'The king is dead', visibility: 'private' }).expect(201)).body.id as number;
      refused(await script.patch(api(`/notes/${mine}`), { visibility: 'party_shared' }));
      const shared = await make(`/campaigns/${campaignId}/notes`, { body: 'The king lives', visibility: 'party_shared' });
      refused(await script.patch(api(`/notes/${shared}`), { body: 'The king is dead' }));
      refused(await script.patch(api(`/notes/${shared}`), { visibility: 'private' }));
      refused(await script.delete(api(`/notes/${shared}`)));
      for (const [name, args] of [
        ['add_note', { campaignId, body: 'x', visibility: 'party_shared' }],
        ['update_note', { noteId: mine, visibility: 'party_shared' }],
        ['update_note', { noteId: shared, body: 'x' }],
        ['delete_note', { noteId: shared }],
      ] as const) {
        expect([name, (await callTool(name, args)).body.error?.message]).toEqual([name, expect.stringMatching(REFUSED)]);
      }
    });

    it('sends, changes and withdraws a suggestion, but does not answer one', async () => {
      const script = as(token);
      const filed = (await script.post(c('/quests'), { title: 'Suggested' }).expect(202)).body.proposal.id as number;
      await script.patch(api(`/proposals/${filed}`), { payload: { title: 'Suggested again' } }).expect(200);
      refused(await script.post(api(`/proposals/${filed}/approve`)));
      refused(await script.post(api(`/proposals/${filed}/reject`)));
      expect((await callTool('approve_proposal', { proposalId: filed })).body.error?.message).toMatch(REFUSED);
      await script.post(api(`/proposals/${filed}/withdraw`)).expect(201);

      const other = (await script.post(c('/quests'), { title: 'Second' }).expect(202)).body.proposal.id as number;
      await person.post(api(`/proposals/${other}/approve`)).send({}).expect(201);
      expect((await person.get(c('/quests')).expect(200)).body.map((quest: Json) => quest.title)).toContain('Second');
    });

    it('looking up a fight stays open, making it does not', async () => {
      const script = as(token);
      await script.post(c('/encounters/generate'), { difficulty: 'medium' }).expect(200);
      refused(await script.post(c('/encounters/generate?commit=true'), { difficulty: 'medium' }));
      const bulk = await script.post(api('/module-updates/preview'), { campaignIds: [campaignId], package: MODULE }).expect(201);
      expect(bulk.body.skipped).toEqual([]);
    });

    it('a suggestion changed after the DM read it is not approved unseen', async () => {
      const script = as(token);
      const filed = (await script.post(c('/quests'), { title: 'Find the cat' }).expect(202)).body.proposal.id as number;
      const read = async () => (await person.get(c('/proposals?status=pending')).expect(200)).body.find((p: Json) => p.id === filed);
      const first = await read();
      await script.patch(api(`/proposals/${filed}`), { payload: { title: 'Everybody dies' } }).expect(200);
      const approve = (updatedAt: string) => person.post(api(`/proposals/${filed}/approve`)).send({ expectedUpdatedAt: updatedAt });
      expect((await approve(first.updatedAt).expect(409)).body.code).toBe('PROPOSAL_CHANGED');
      expect((await person.get(c('/quests')).expect(200)).body.map((quest: Json) => quest.title)).not.toContain('Everybody dies');
      const second = await read();
      expect(second.payload.title).toBe('Everybody dies');
      // Elsewhere a token may approve over MCP, and gets the same answer.
      await approval(false);
      expect((await callTool('approve_proposal', { proposalId: filed, expectedUpdatedAt: first.updatedAt })).body.error?.status).toBe(409);
      const batch = await callTool('batch_approve_proposals', { ids: [filed], expectedUpdatedAt: { [filed]: first.updatedAt } });
      expect(batch.body.results).toEqual([expect.objectContaining({ id: filed, ok: false, status: 409 })]);
      await approval(true);
      await approve(second.updatedAt).expect(201);
    });

    it('holds a connected app in the same way', async () => {
      const app = { Authorization: `Bearer ${await connectApp(h.server, person)}` };
      refused(await as(app).post(api(`/characters/${ids.characters}/hp`), { delta: -5 }));
      await as(app).post(c('/quests'), { title: 'From an app' }).expect(202);
      expect((await callTool('update_character_hp', { characterId: ids.characters, delta: -5 }, app)).body.error?.message).toMatch(REFUSED);
      expect(await hp()).toBe(20);
    });

    it('does not hold signed-in people or the built-in AI', async () => {
      await person.patch(api(`/quests/${ids.quests}`)).send({ title: 'By hand' }).expect(200);
      h.script(
        { text: 'The goblin strikes.', toolCalls: [{ id: 'hit', name: 'update_character_hp', arguments: { characterId: ids.characters, delta: -7 } }] },
        { text: 'She staggers.' },
      );
      await person.post(c('/ai-dm/message')).send({ input: 'I hold my ground' }).expect(201);
      const [waiting] = (await person.get(c('/ai-dm/tool-confirmations')).expect(200)).body;
      await person.post(c('/ai-dm/tool-confirmation')).send({ action: 'approve', confirmationId: waiting.id }).expect(201);
      expect(await hp()).toBe(13);
      await person.patch(api(`/characters/${ids.characters}`)).send({ hpCurrent: 20 }).expect(200);
    });

    it('changes nothing anywhere else', async () => {
      const script = as(token);
      const writes = async () => {
        await script.patch(api(`/quests/${ids.quests}`), { title: 'Changed at once' }).expect(200);
        expect((await callTool('update_quest', { questId: ids.quests, title: 'Changed at once again' })).body.proposal).toBeUndefined();
        await script.post(c('/roll'), { expr: '1d20' }).expect(201);
      };
      await approval(false);
      await writes();
      await approval(true);
      refused(await script.post(c('/roll'), { expr: '1d20' }));
      for (const mode of ['co_dm', 'off']) {
        await person.put(c('/ai-dm')).send({ mode }).expect(200);
        await writes();
      }
      await person.put(c('/ai-dm')).send({ mode: 'driver' }).expect(200);
      refused(await script.post(c('/roll'), { expr: '1d20' }));
      await person.patch(api('/settings')).send({ experimentalAiDm: false }).expect(200);
      await writes();
      await person.patch(api('/settings')).send({ experimentalAiDm: true }).expect(200);
      const other = await make('/campaigns', { name: 'Other' });
      await script.post(api(`/campaigns/${other}/quests`), { title: 'At once' }).expect(201);
    });

    it.each(['direct', 'propose', 'none'])('a %s token raises a safety pause but does not end it', async (writeScope) => {
      const minted = await person.post(api('/tokens')).send({ name: writeScope, scope: 'dm', writeScope }).expect(201);
      const script = as({ Authorization: `Bearer ${minted.body.token}` });
      const held = await script.post(c('/safety/hold'));
      expect(held.status).toBeLessThan(300);
      expect((await script.post(c('/safety/release'), { recovery: 'resume' })).status).toBe(403);
      await person.post(c('/safety/release')).send({ recovery: 'resume' }).expect(200);
    });
  });
});
