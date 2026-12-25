import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import JSZip from 'jszip';
import request from 'supertest';
import { APP_VERSION } from '../src/common/build-metadata';
import { closeTestApp, createTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

/**
 * Issue #2305 — a backup from a newer Campfire is refused before any live data is
 * touched, and a restore whose database cannot be opened puts the earlier data back.
 */

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108020000009077' +
    '53de0000000c4944415408d763f8ffff3f0005fe02fea1399e1e0000000049454e44ae426082',
  'hex',
);
const NEWER = '99.4.0';

function bufferParser() {
  return (res: request.Response, callback: (err: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => callback(null, Buffer.concat(chunks)));
  };
}

/** Rewrite the archive's database and manifest the way another Campfire would have written them. */
async function rewriteArchive(
  archive: Buffer,
  change: { db?: (db: Database.Database) => void; manifest?: (manifest: Record<string, unknown>) => void },
): Promise<Buffer> {
  const zip = await JSZip.loadAsync(archive);
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as Record<string, unknown>;
  if (change.db) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'campfire-archive-edit-'));
    try {
      const file = path.join(dir, 'campfire.db');
      fs.writeFileSync(file, await zip.file('db/campfire.db')!.async('nodebuffer'));
      const db = new Database(file);
      try {
        change.db(db);
      } finally {
        db.close();
      }
      const bytes = fs.readFileSync(file);
      zip.file('db/campfire.db', bytes);
      manifest.dbBytes = bytes.length;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  change.manifest?.(manifest);
  zip.file('manifest.json', JSON.stringify(manifest));
  return zip.generateAsync({ type: 'nodebuffer' });
}

const stampDb = (version: string) => (db: Database.Database) => {
  db.prepare("UPDATE __db_meta SET value = ? WHERE key = 'app_version'").run(version);
};

describe('restore refuses a newer backup and survives one it cannot open (e2e, #2305)', () => {
  let ctx: TestAppContext;
  let admin: ReturnType<typeof request.agent>;
  let archive: Buffer;
  let laterCampaignId: number;
  let laterAttachmentId: number;

  const send = (url: string, file: Buffer) => {
    const req = admin.post(`/api/v1/backup/${url}`);
    if (url === 'restore') req.field('confirm', 'RESTORE');
    return req.attach('file', file, { filename: 'b.zip', contentType: 'application/zip' });
  };

  const upload = async (campaignId: number): Promise<number> => {
    const res = await admin
      .post(`/api/v1/campaigns/${campaignId}/attachments`)
      .field('kind', 'portrait')
      .attach('file', TINY_PNG, { filename: 'hero.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    return res.body.id as number;
  };

  /** What was added AFTER the backup is still there: rows, files and the AI key. */
  const expectEarlierData = async (): Promise<void> => {
    const campaign = await admin.get(`/api/v1/campaigns/${laterCampaignId}`);
    expect(campaign.status).toBe(200);
    expect(campaign.body.name).toBe('Made after the backup');
    const file = await admin.get(`/api/v1/attachments/${laterAttachmentId}/file`).buffer(true).parse(bufferParser());
    expect(file.status).toBe(200);
    expect((file.body as Buffer).equals(TINY_PNG)).toBe(true);
    expect(fs.readFileSync(path.join(ctx.dataDir, 'ai-config.key'), 'utf8')).toBe('cafebabe'.repeat(8));
    expect(fs.readdirSync(ctx.dataDir).filter((name) => /restore-rollback|incoming/.test(name))).toEqual([]);
  };

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    admin = request.agent(ctx.app.getHttpServer());
    await admin.post('/api/v1/auth/setup').send({ username: 'refusal-admin', password: 'admin-password-1' });
    const first = await admin.post('/api/v1/campaigns').send({ name: 'In the backup' });
    await upload(first.body.id);
    fs.writeFileSync(path.join(ctx.dataDir, 'ai-config.key'), 'cafebabe'.repeat(8), { mode: 0o600 });
    archive = (await admin.get('/api/v1/backup').buffer(true).parse(bufferParser())).body as Buffer;

    laterCampaignId = (await admin.post('/api/v1/campaigns').send({ name: 'Made after the backup' })).body.id;
    laterAttachmentId = await upload(laterCampaignId);
  });

  afterAll(async () => {
    await closeTestApp(ctx);
  });

  it.each([
    ['database and manifest', { db: stampDb(NEWER), manifest: (m: Record<string, unknown>) => { m.appVersion = NEWER; } }],
    ['database only, with no version in the manifest', { db: stampDb(NEWER), manifest: (m: Record<string, unknown>) => { delete m.appVersion; } }],
    ['manifest only', { manifest: (m: Record<string, unknown>) => { m.appVersion = NEWER; } }],
    ['manifest, in a newer archive format', { manifest: (m: Record<string, unknown>) => { m.appVersion = NEWER; m.version = 42; } }],
  ])('refuses a newer version named in the %s, on inspect and restore', async (_where, change) => {
    const newer = await rewriteArchive(archive, change);
    for (const url of ['inspect', 'restore']) {
      const res = await send(url, newer);
      expect({ url, status: res.status }).toEqual({ url, status: 400 });
      expect(res.body.message).toContain(`made by Campfire ${NEWER}`);
      expect(res.body.message).toContain(`this server (${APP_VERSION})`);
    }
    await expectEarlierData();
  });

  it('puts database, uploads and key back when the restored database cannot be migrated', async () => {
    // Passes every check on the archive, then fails on the last step of opening:
    // after the migrations ran, when the version is recorded.
    const broken = await rewriteArchive(archive, {
      db: (db) => {
        db.exec("CREATE TRIGGER broken BEFORE INSERT ON __db_meta BEGIN SELECT RAISE(ABORT, 'cannot be opened'); END");
      },
    });
    const res = await send('restore', broken);
    expect(res.status).toBe(500);
    expect(res.body.message).toMatch(/restore was undone.*running with the data it had before/);
    await expectEarlierData();

    // Still a working server, not just a readable one.
    const write = await admin.post('/api/v1/campaigns').send({ name: 'Written after the failed restore' });
    expect(write.status).toBe(201);
    expect((await request(ctx.app.getHttpServer()).get('/readyz')).status).toBe(200);
  });

  it('starts again on the same folder after the failed restore', async () => {
    await ctx.app.close();
    ctx = await createTestApp({ dataDir: ctx.dataDir });
    admin = request.agent(ctx.app.getHttpServer());
    await admin.post('/api/v1/auth/login').send({ username: 'refusal-admin', password: 'admin-password-1' });
    await expectEarlierData();
    const names = ((await admin.get('/api/v1/campaigns')).body as Array<{ name: string }>).map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['Made after the backup', 'Written after the failed restore']));
  });

  it('still restores an older backup without a version stamp and migrates it', async () => {
    const older = await rewriteArchive(archive, {
      db: (db) => {
        db.exec(`
          DROP TABLE __db_meta;
          ALTER TABLE campaigns DROP COLUMN narration_language;
          DELETE FROM __migrations WHERE name = '0087_campaigns_narration_language';
        `);
      },
      manifest: (m) => { delete m.appVersion; },
    });
    expect((await send('inspect', older)).status).toBe(200);
    const res = await send('restore', older);
    expect(res.status).toBe(200);
    expect(res.body.phases.at(-1)).toBe('cleanup');

    const campaigns = (await admin.get('/api/v1/campaigns')).body as Array<{ name: string; narrationLanguage: string }>;
    expect(campaigns.map((c) => c.name)).toEqual(['In the backup']);
    expect(campaigns[0].narrationLanguage).toBe('en');
    expect(fs.readdirSync(ctx.dataDir).filter((name) => /restore-rollback|incoming/.test(name))).toEqual([]);
  });
});
