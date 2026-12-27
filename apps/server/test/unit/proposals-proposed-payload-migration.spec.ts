import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/db/db.module';

/**
 * Before `proposals.proposed_payload` nobody wrote down whether a DM changed a proposal while
 * approving it. The author of such an old one must not read what may be the DM's words.
 */
it('an upgrade withholds approved proposals that a DM may have changed, and no others', () => {
  const dir = mkdtempSync(join(tmpdir(), 'campfire-migration-'));
  const path = join(dir, 'campfire.db');
  const read = () => {
    const raw = new Database(path);
    try {
      return raw.prepare('SELECT status, action, payload, proposed_payload AS own FROM proposals ORDER BY id').all();
    } finally {
      raw.close();
    }
  };
  try {
    openDatabase(dir).sqlite.close();
    const raw = new Database(path);
    raw.pragma('foreign_keys = OFF');
    raw.exec('ALTER TABLE proposals DROP COLUMN proposed_payload');
    raw.prepare("DELETE FROM __migrations WHERE name = '0196_proposals_proposed_payload'").run();
    const insert = raw.prepare(
      "INSERT INTO proposals (campaign_id, entity_type, entity_id, action, payload, proposer, status, created_at, updated_at) VALUES (1, 'npc', 1, ?, '{\"name\":\"x\"}', 'p', ?, '', '')",
    );
    for (const [action, status] of [['create', 'approved'], ['delete', 'approved'], ['update', 'pending'], ['update', 'rejected']]) insert.run(action, status);
    raw.pragma('foreign_keys = ON');
    raw.close();

    openDatabase(dir).sqlite.close();
    const payload = '{"name":"x"}';
    const expected = [
      { action: 'create', status: 'approved', payload, own: '{}' },
      { action: 'delete', status: 'approved', payload, own: null },
      { action: 'update', status: 'pending', payload, own: null },
      { action: 'update', status: 'rejected', payload, own: null },
    ];
    expect(read()).toEqual(expected);
    openDatabase(dir).sqlite.close();
    expect(read()).toEqual(expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
