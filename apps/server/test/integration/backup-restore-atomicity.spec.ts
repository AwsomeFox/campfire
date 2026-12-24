import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Logger } from '@nestjs/common';
import Database from 'better-sqlite3';
import { DbHolder, type DrizzleDb } from '../../src/db/db.module';
import { SettingsService } from '../../src/modules/settings/settings.service';
import { AuditService } from '../../src/modules/audit/audit.service';
import { BackupService, RESTORE_CONFIRM_TOKEN } from '../../src/modules/backup/backup.service';
import { AiProviderConfigService } from '../../src/modules/ai-provider-config/ai-provider-config.service';
import { AttachmentsService } from '../../src/modules/attachments/attachments.service';
// Issue #604: AttachmentsService now delegates responsive derivative generation.
import { AttachmentDerivativesService } from '../../src/modules/attachments/attachment-derivatives.service';
import { FsDeletionService } from '../../src/modules/attachments/fs-deletion.service';
import {
  __setRestoreApplyFaultInjector,
  applyRestoredState,
  type RestoreApplyFaultPoint,
} from '../../src/modules/backup/backup-restore-apply';
import type { RequestUser } from '../../src/common/user.types';

/**
 * Issue #497 — whole-server restore must stage + validate first, then atomically
 * swap DB/uploads with a retained rollback snapshot. Fault injection at every I/O
 * boundary must leave the live instance intact (automatic rollback).
 */

const PASSPHRASE = 'correct-horse-battery-staple';
const LIVE_KEY = 'cafebabe'.repeat(8);
const ARCHIVE_KEY = 'feedface'.repeat(8);

const testUser: RequestUser = {
  id: '1',
  name: 'admin',
  serverRole: 'admin',
};

const MARKER_CAMPAIGN = 'restore-atomicity-marker-campaign';
const ARCHIVE_CAMPAIGN = 'restore-atomicity-archive-campaign';

describe('backup restore atomicity (#497, real SQLite + filesystem)', () => {
  let dataDir: string;
  let holder: DbHolder;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    prevDataDir = process.env.DATA_DIR;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campfire-restore-atomic-'));
    process.env.DATA_DIR = dataDir;
    delete process.env.AI_CONFIG_KEY;
    holder = new DbHolder();
    seedLiveState();
  });

  afterEach(() => {
    __setRestoreApplyFaultInjector(null);
    holder?.onApplicationShutdown();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function seedLiveState(): void {
    const now = new Date().toISOString();
    holder.raw
      .prepare('INSERT INTO campaigns (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(1, MARKER_CAMPAIGN, now, now);
    fs.writeFileSync(path.join(dataDir, 'ai-config.key'), LIVE_KEY, { mode: 0o600 });
  }

  function liveMarkerCampaign(): string | undefined {
    const row = holder.raw
      .prepare('SELECT name FROM campaigns WHERE id = 1')
      .get() as { name: string } | undefined;
    return row?.name;
  }

  function liveKeyfile(): string {
    return fs.readFileSync(path.join(dataDir, 'ai-config.key'), 'utf8').trim();
  }

  function makeService(): BackupService {
    const db = holder.proxy as DrizzleDb;
    const audit = new AuditService(db);
    const aiProviderConfig = { invalidateCachedKey: jest.fn() } as unknown as AiProviderConfigService;
    return new BackupService(
      holder,
      audit,
      new SettingsService(db),
      new AttachmentsService(db, audit, new FsDeletionService(db, audit), new AttachmentDerivativesService(db)),
      aiProviderConfig,
    );
  }

  async function buildAlternateArchive(): Promise<Buffer> {
    holder.raw.prepare('UPDATE campaigns SET name = ? WHERE id = 1').run(ARCHIVE_CAMPAIGN);
    fs.writeFileSync(path.join(dataDir, 'ai-config.key'), ARCHIVE_KEY, { mode: 0o600 });
    const archive = await makeService().buildBackup({ keyPassphrase: PASSPHRASE });
    holder.raw.prepare('UPDATE campaigns SET name = ? WHERE id = 1').run(MARKER_CAMPAIGN);
    fs.writeFileSync(path.join(dataDir, 'ai-config.key'), LIVE_KEY, { mode: 0o600 });
    return archive;
  }

  async function restoreArchive(
    service: BackupService,
    archive: Buffer,
    options?: { onProgress?: (phase: string) => void; signal?: AbortSignal },
  ) {
    const stageDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'campfire-restore-test-'));
    const archivePath = path.join(stageDir, 'archive.zip');
    try {
      await fs.promises.writeFile(archivePath, archive, { mode: 0o600 });
      return await service.restoreFile(archivePath, RESTORE_CONFIRM_TOKEN, testUser, {
        keyPassphrase: PASSPHRASE,
        ...options,
      });
    } finally {
      await fs.promises.rm(stageDir, { recursive: true, force: true });
    }
  }

  it('restores successfully and reports progress phases', async () => {
    const service = makeService();
    const archive = await buildAlternateArchive();
    const phases: string[] = [];
    const result = await restoreArchive(service, archive, {
      onProgress: (phase) => phases.push(phase),
    });
    expect(result.ok).toBe(true);
    expect(result.phases).toContain('cleanup');
    expect(phases).toContain('swapping-database');
    expect(liveMarkerCampaign()).toBe(ARCHIVE_CAMPAIGN);
    expect(liveKeyfile()).toBe(ARCHIVE_KEY);
  });

  it('honors cancellation at the final boundary before applying staged state', async () => {
    const service = makeService();
    const archive = await buildAlternateArchive();
    const controller = new AbortController();

    await expect(restoreArchive(service, archive, {
      signal: controller.signal,
      onProgress: (phase) => {
        if (phase === 'staging-uploads') controller.abort();
      },
    })).rejects.toThrow('Restore was cancelled before it was applied');

    expect(liveMarkerCampaign()).toBe(MARKER_CAMPAIGN);
    expect(liveKeyfile()).toBe(LIVE_KEY);
  });

  const faultPoints: RestoreApplyFaultPoint[] = [
    'after-db-snapshot',
    'after-rollback-snapshot',
    'after-stage-incoming-db',
    'after-stage-incoming-uploads',
    'after-db-swap',
    'after-uploads-swap',
    'after-keyfile-swap',
    'during-health-check',
  ];

  it.each(faultPoints)(
    'rolls back automatically when apply fails at %s',
    async (point) => {
      const service = makeService();
      const archive = await buildAlternateArchive();
      __setRestoreApplyFaultInjector((p) => {
        if (p === point) throw new Error(`injected restore failure at ${p}`);
      });

      await expect(restoreArchive(service, archive)).rejects.toThrow(
        `injected restore failure at ${point}`,
      );

      expect(liveMarkerCampaign()).toBe(MARKER_CAMPAIGN);
      expect(liveKeyfile()).toBe(LIVE_KEY);
    },
  );

  /** Swap in a database holding ARCHIVE_CAMPAIGN, without opening it — the state between swap and open. */
  function swapWithoutOpening(restoredKeyBytes: Buffer | null = null) {
    const stage = path.join(dataDir, 'stage');
    fs.mkdirSync(stage);
    holder.raw.exec(`VACUUM INTO '${path.join(stage, 'campfire.db')}'`);
    const staged = new Database(path.join(stage, 'campfire.db'));
    staged.prepare('UPDATE campaigns SET name = ? WHERE id = 1').run(ARCHIVE_CAMPAIGN);
    staged.close();
    holder.onApplicationShutdown();
    return applyRestoredState({
      dataDir,
      stagedDbPath: path.join(stage, 'campfire.db'),
      stagedUploadsDir: path.join(stage, 'uploads'),
      restoredKeyBytes,
      aiKeyfileName: 'ai-config.key',
      envKeyManaged: false,
    });
  }

  function rollbackCopies(): string[] {
    return fs.readdirSync(dataDir).filter((name) => name.startsWith('.restore-rollback-'));
  }

  /** The messages written to the log at `level` while `run` runs that name a rollback copy. */
  function logged(level: 'warn' | 'error', run: () => void): string[] {
    const spy = jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    try {
      run();
      return spy.mock.calls.map(([message]) => String(message)).filter((m) => m.includes('.restore-rollback-'));
    } finally {
      spy.mockRestore();
    }
  }

  it('after a crash between swap and open, the next start goes on with the restored data and names the copy (#2305)', () => {
    fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'uploads', 'earlier.png'), 'earlier');
    swapWithoutOpening(Buffer.from(ARCHIVE_KEY));
    const warnings = logged('warn', () => {
      holder = new DbHolder();
    });
    expect(liveMarkerCampaign()).toBe(ARCHIVE_CAMPAIGN);
    // The earlier data was not dropped before the restored database had been opened.
    const [copy, ...others] = rollbackCopies();
    expect(others).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      `${path.join(dataDir, copy)} holds the earlier database (db/campfire.db), ` +
        'the earlier uploads (uploads), the earlier AI key (ai-config.key)',
    );
    expect(warnings[0]).toMatch(/put it back by hand or delete it/);
    // Start only reports it.
    expect(fs.readFileSync(path.join(dataDir, copy, 'uploads', 'earlier.png'), 'utf8')).toBe('earlier');
    expect(fs.readFileSync(path.join(dataDir, copy, 'ai-config.key'), 'utf8')).toBe(LIVE_KEY);
  });

  it.each([
    ['is missing', (db: string) => fs.rmSync(db), /campfire\.db is MISSING/],
    ['cannot be opened', (db: string) => fs.writeFileSync(db, 'not a database '.repeat(100)), /not a database/],
  ])('names the copy also when the start fails because the database %s (#2305)', (_what, damage, reason) => {
    swapWithoutOpening();
    const live = path.join(dataDir, 'campfire.db');
    damage(live);
    const warnings = logged('warn', () => expect(() => new DbHolder()).toThrow(reason));
    const [copy] = rollbackCopies();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`${path.join(dataDir, copy)} holds the earlier database (db/campfire.db)`);

    // Put back by hand, as the operations page describes.
    fs.rmSync(live, { force: true });
    fs.renameSync(path.join(dataDir, copy, 'db', 'campfire.db'), live);
    holder = new DbHolder();
    expect(liveMarkerCampaign()).toBe(MARKER_CAMPAIGN);
  });

  it('deletes the earlier database first, so that a kill in between leaves no copy that looks whole (#2305)', () => {
    const applied = swapWithoutOpening();
    const [copy] = rollbackCopies();
    const folder = path.join(dataDir, copy);
    const earlier = path.join(folder, 'db', 'campfire.db');
    expect(fs.existsSync(earlier)).toBe(true);
    const remove = fs.rmSync;
    let stillThere: boolean | undefined;
    const spy = jest.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (target === folder) stillThere = fs.existsSync(earlier);
      remove(target, options);
    });
    try {
      applied.finish();
    } finally {
      spy.mockRestore();
    }
    expect(stillThere).toBe(false);
    expect(rollbackCopies()).toEqual([]);
  });

  it('says nothing about a copy at a start without one (#2305)', () => {
    holder.onApplicationShutdown();
    expect(logged('warn', () => {
      holder = new DbHolder();
    })).toEqual([]);
  });

  it('keeps the rollback copy, and names it in the log, when putting it back fails (#2305)', () => {
    const applied = swapWithoutOpening();
    let errors: string[] = [];
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('disk says no');
    });
    try {
      errors = logged('error', () => expect(() => applied.undo()).toThrow('disk says no'));
    } finally {
      rename.mockRestore();
    }
    const [copy] = rollbackCopies();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('disk says no');
    expect(errors[0]).toContain(path.join(dataDir, copy));
    const earlier = new Database(path.join(dataDir, copy, 'db', 'campfire.db'), { readonly: true });
    try {
      expect(earlier.prepare('SELECT name FROM campaigns WHERE id = 1').get()).toEqual({ name: MARKER_CAMPAIGN });
    } finally {
      earlier.close();
    }
  });
});
