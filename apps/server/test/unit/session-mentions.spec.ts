/**
 * Unit coverage for issue #2218's second-round redesign: a session recap is
 * party-visible text, stored and shown exactly as written — no write-time
 * normalization, no read-time name resolution. The secrecy work happens one
 * level up, at the `@`-mention PICKER (covered in search.e2e-spec.ts and
 * MarkdownEditorMention.spec.tsx), which only ever offers an entity a player
 * can already see. This file covers the two things that still need `/.cf/`
 * token parsing: the backlink matcher (by href only, never by label) and the
 * clone/import id remap (which drops a link rather than letting a stale id
 * silently resolve to an unrelated entity on a different server).
 */
import { openDatabase } from '../../src/db/db.module';
import { campaigns, sessions } from '../../src/db/schema';
import { SessionMentionsService, stripMentionLinksToPlainLabel } from '../../src/modules/sessions/session-mentions.service';
import { makeTempDataDir } from '../integration/fixtures';

describe('stripMentionLinksToPlainLabel (issue #2218 review item 6)', () => {
  test('strips a typed link down to just its label', () => {
    expect(stripMentionLinksToPlainLabel('We met [Captain Varos](/.cf/npc/5) at the gate.')).toBe(
      'We met Captain Varos at the gate.',
    );
  });

  test('unescapes a label that was itself escaped on insert', () => {
    expect(stripMentionLinksToPlainLabel('Saw [Zarkov \\[the Blade\\]](/.cf/npc/2) once.')).toBe('Saw Zarkov [the Blade] once.');
    expect(stripMentionLinksToPlainLabel('[Back\\\\](/.cf/npc/9)')).toBe('Back\\');
  });

  test('strips multiple tokens, including back-to-back ones', () => {
    const text = '[A](/.cf/npc/1)[B](/.cf/quest/2) and [C](/.cf/faction/3).';
    expect(stripMentionLinksToPlainLabel(text)).toBe('AB and C.');
  });

  test('is a no-op on text with no token, and on an empty string', () => {
    expect(stripMentionLinksToPlainLabel('Plain prose, no mentions.')).toBe('Plain prose, no mentions.');
    expect(stripMentionLinksToPlainLabel('')).toBe('');
  });

  test('does not match a plain markdown link with no /.cf/ href', () => {
    expect(stripMentionLinksToPlainLabel('[Google](https://google.com)')).toBe('[Google](https://google.com)');
  });

  test('leaves a malformed/dangling token alone rather than mangling it', () => {
    // No closing paren at all — never matched, so the raw fragment passes through
    // unchanged (a cosmetic artifact of a truncated excerpt, not a parsing bug).
    const dangling = 'Start. [Zarkov](/.cf/npc/1';
    expect(stripMentionLinksToPlainLabel(dangling)).toBe(dangling);
  });

  test('a 100,000-character run of brackets completes quickly (issue #2218 review — no quadratic scan)', () => {
    const hostile = '['.repeat(100_000);
    const start = Date.now();
    stripMentionLinksToPlainLabel(hostile);
    expect(Date.now() - start).toBeLessThan(500);
  });
});

describe('SessionMentionsService.findReferencingSessions (issue #2218 backlinks)', () => {
  let db: any;
  let campaignId: number;
  let service: SessionMentionsService;

  beforeEach(() => {
    const dataDir = makeTempDataDir();
    db = openDatabase(dataDir).orm;
    service = new SessionMentionsService(db);
    const ts = new Date().toISOString();
    const [camp] = db.insert(campaigns).values({ name: 'Backlinks Test', createdAt: ts, updatedAt: ts }).returning().all();
    campaignId = camp.id;
  });

  function seedSession(overrides: { number: number; title?: string; recap?: string; dmSecret?: string }) {
    const ts = new Date().toISOString();
    const [row] = db
      .insert(sessions)
      .values({
        campaignId,
        number: overrides.number,
        title: overrides.title ?? '',
        recap: overrides.recap ?? '',
        dmSecret: overrides.dmSecret ?? '',
        createdAt: ts,
        updatedAt: ts,
      })
      .returning()
      .all();
    return row;
  }

  test('matches a typed mention in the party-visible recap for any role, by href only — label content never matters', async () => {
    seedSession({ number: 1, title: 'The Gate', recap: 'We met [Captain Varos](/.cf/npc/5) at the gate.' });
    const dm = await service.findReferencingSessions(campaignId, 'dm', 'npc', 5);
    const player = await service.findReferencingSessions(campaignId, 'player', 'npc', 5);
    expect(dm).toEqual([{ id: expect.any(Number), number: 1, title: 'The Gate' }]);
    expect(player).toEqual(dm);
  });

  test('a mention authored only in dmSecret is visible to the DM and invisible to a non-DM', async () => {
    seedSession({
      number: 2,
      title: 'The Ambush',
      recap: 'Nothing suspicious happened.',
      dmSecret: 'The ambush was orchestrated by [The Black Banner](/.cf/faction/9).',
    });
    const dm = await service.findReferencingSessions(campaignId, 'dm', 'faction', 9);
    const player = await service.findReferencingSessions(campaignId, 'player', 'faction', 9);
    expect(dm).toHaveLength(1);
    expect(player).toEqual([]);
  });

  test('id=2 never matches a stored id=25 token for the same type (prefix collision)', async () => {
    seedSession({ number: 3, recap: 'Found at [The Sunken Vault](/.cf/location/25).' });
    expect(await service.findReferencingSessions(campaignId, 'dm', 'location', 25)).toHaveLength(1);
    expect(await service.findReferencingSessions(campaignId, 'dm', 'location', 2)).toEqual([]);
  });

  test('a token for a different entity type at the same numeric id never cross-matches', async () => {
    seedSession({ number: 4, recap: 'Delivered to [Captain Varos](/.cf/npc/5).' });
    expect(await service.findReferencingSessions(campaignId, 'dm', 'npc', 5)).toHaveLength(1);
    expect(await service.findReferencingSessions(campaignId, 'dm', 'quest', 5)).toEqual([]);
  });

  test('matches regardless of label content, including a bracket-containing label', async () => {
    seedSession({ number: 5, recap: 'Saw [Zarkov \\[the Blade\\]](/.cf/npc/7) once.' });
    expect(await service.findReferencingSessions(campaignId, 'dm', 'npc', 7)).toHaveLength(1);
  });

  test('returns every matching session, newest-first, and nothing for an unmentioned entity', async () => {
    seedSession({ number: 1, title: 'First', recap: 'Saw [Captain Varos](/.cf/npc/7) once.' });
    seedSession({ number: 3, title: 'Third', recap: 'Saw [Captain Varos](/.cf/npc/7) again.' });
    seedSession({ number: 2, title: 'Second', recap: 'No mention here.' });
    const matches = await service.findReferencingSessions(campaignId, 'dm', 'npc', 7);
    expect(matches.map((m) => m.number)).toEqual([3, 1]);
    expect(await service.findReferencingSessions(campaignId, 'dm', 'npc', 999)).toEqual([]);
  });

  test('a 100,000-character hostile recap does not stall the matcher (issue #2218 review item 4 — linear time)', async () => {
    seedSession({ number: 6, recap: '['.repeat(100_000) });
    const start = Date.now();
    await service.findReferencingSessions(campaignId, 'dm', 'npc', 1);
    expect(Date.now() - start).toBeLessThan(500);
  });

  test('renaming the entity does not change the backlink — it matches by id, not by the (possibly now-stale) label', async () => {
    seedSession({ number: 7, recap: 'Saw [Old Name](/.cf/npc/42) once.' });
    const matches = await service.findReferencingSessions(campaignId, 'dm', 'npc', 42);
    expect(matches).toHaveLength(1);
  });
});

describe('SessionMentionsService.remapOrDropMentionLinks (issue #2218 review item 5 — clone/import)', () => {
  const service = new SessionMentionsService({} as any);

  test('rewrites each token id through its matching map, preserving the label exactly', () => {
    const text = '[Captain Varos](/.cf/npc/1) and [The Hidden Conspiracy](/.cf/quest/2)';
    const remapped = service.remapOrDropMentionLinks(text, {
      npc: new Map([[1, 101]]),
      quest: new Map([[2, 202]]),
    });
    expect(remapped).toBe('[Captain Varos](/.cf/npc/101) and [The Hidden Conspiracy](/.cf/quest/202)');
  });

  test('a token whose id has no entry in its map drops the link and keeps only the (unescaped) label as plain words', () => {
    const remapped = service.remapOrDropMentionLinks('Slain: [Gone Ghost](/.cf/npc/1).', { npc: new Map() });
    expect(remapped).toBe('Slain: Gone Ghost.');
  });

  test('a token whose type has no map at all also drops the link rather than keeping a now-meaningless id', () => {
    // This is the review's core finding: an id with no map entry must NEVER be left
    // as-is, because a fresh server's ids restart at 1 and could collide with a
    // real, unrelated entity.
    const remapped = service.remapOrDropMentionLinks('[King Is The Traitor](/.cf/arc/5) happened.', {});
    expect(remapped).toBe('King Is The Traitor happened.');
  });

  test('never silently retargets: an unmapped id is dropped even when that exact number IS present as a key for a different id', () => {
    const remapped = service.remapOrDropMentionLinks('[Old Villain](/.cf/npc/1) did it.', {
      npc: new Map([[2, 1]]), // id 2 -> 1, but the token's id (1) has no entry of its own
    });
    expect(remapped).toBe('Old Villain did it.');
  });

  test('a label escaped on insert is unescaped when dropped to plain words', () => {
    const remapped = service.remapOrDropMentionLinks('[Zarkov \\[the Blade\\]](/.cf/npc/1) left.', {});
    expect(remapped).toBe('Zarkov [the Blade] left.');
  });

  test('is a no-op on text with no token', () => {
    expect(service.remapOrDropMentionLinks('Plain prose.', {})).toBe('Plain prose.');
  });

  test('a 100,000-character hostile string completes quickly', () => {
    const start = Date.now();
    service.remapOrDropMentionLinks('['.repeat(100_000), {});
    expect(Date.now() - start).toBeLessThan(500);
  });
});

