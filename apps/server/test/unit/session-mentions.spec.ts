/**
 * Mentions in session text (issue #2218): excerpts, backlinks, and the id remap that
 * clone and import share. Recaps are stored as written; only link ADDRESSES are matched.
 */
import { openDatabase } from '../../src/db/db.module';
import { campaigns, sessions } from '../../src/db/schema';
import {
  SessionMentionsService,
  remapMentionIds,
  stripMentionLinksToPlainLabel,
} from '../../src/modules/sessions/session-mentions.service';
import { makeTempDataDir } from '../integration/fixtures';

describe('stripMentionLinksToPlainLabel ', () => {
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

  test('leaves an escaped bracket alone: it is literal text, not a link', () => {
    expect(stripMentionLinksToPlainLabel('Write \\[Vex](/.cf/npc/1) so.')).toBe('Write \\[Vex](/.cf/npc/1) so.');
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

  test.each([
    ['an ordinary web address', '[Bob](https://e.com/.cf/npc/7)'],
    ['a longer path', '[Bob](/.cf/npc/7/more)'],
    ['a bare address in prose', 'See /.cf/npc/7 for more.'],
    ['an autolinked web address', 'https://e.com/.cf/npc/7'],
  ])('does not count %s', async (_name, recap) => {
    seedSession({ number: 8, recap });
    expect(await service.findReferencingSessions(campaignId, 'dm', 'npc', 7)).toEqual([]);
  });

  test.each([
    ['a title', '[Bob](/.cf/npc/7 "the brave")'],
    ['angle brackets', '[Bob](</.cf/npc/7>)'],
    ['nested brackets', '[Bob [the Red] Smith](/.cf/npc/7)'],
    ['a reference definition', '[Bob][b]\n\n[b]: /.cf/npc/7'],
  ])('counts a link with %s', async (_name, recap) => {
    seedSession({ number: 9, recap });
    expect(await service.findReferencingSessions(campaignId, 'dm', 'npc', 7)).toHaveLength(1);
  });

  test('renaming the entity does not change the backlink — it matches by id, not by the (possibly now-stale) label', async () => {
    seedSession({ number: 7, recap: 'Saw [Old Name](/.cf/npc/42) once.' });
    const matches = await service.findReferencingSessions(campaignId, 'dm', 'npc', 42);
    expect(matches).toHaveLength(1);
  });
});

describe('remapMentionIds (clone and import)', () => {
  const idMaps = { npc: new Map([[2, 102]]), quest: new Map([[2, 202]]) };

  test('gives each link the new id of its own type and changes nothing else', () => {
    expect(remapMentionIds('[Captain Varos](/.cf/npc/2) and [The $& Plot](/.cf/quest/2).', idMaps)).toBe(
      '[Captain Varos](/.cf/npc/102) and [The $& Plot](/.cf/quest/202).',
    );
  });

  test('an id or type without a copy becomes 0, never a number that another entity could have', () => {
    expect(remapMentionIds('[Ghost](/.cf/npc/1) and [Twist](/.cf/arc/2).', idMaps)).toBe(
      '[Ghost](/.cf/npc/0) and [Twist](/.cf/arc/0).',
    );
  });

  test.each([
    '[Bob](/.cf/npc/# "the brave")',
    '[Bob [the Red] Smith](/.cf/npc/#)',
    '[Bob](</.cf/npc/#>)',
    '[Bob](</.cf/npc/#> "the brave")',
    '[Bob]( /.cf/npc/# )',
    '[Bob][b]\n\n[b]: /.cf/npc/#',
    '![Bob](/.cf/npc/#)',
    '`[Bob](/.cf/npc/#)`',
    '\\[Bob](/.cf/npc/#)',
  ])('%s: only the id changes', (form) => {
    expect(remapMentionIds(form.replace('#', '2'), idMaps)).toBe(form.replace('#', '102'));
    expect(remapMentionIds(form.replace('#', '1'), idMaps)).toBe(form.replace('#', '0'));
  });

  test.each(['Plain prose.', '[Bob](https://e.com/.cf/npc/2)', '[Bob](/.cf/npc/2/more)', 'See /.cf/npc/2.'])(
    'leaves %s alone',
    (text) => expect(remapMentionIds(text, idMaps)).toBe(text),
  );
});

describe('hostile text costs linear time', () => {
  const SIZE = 200_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  const units = [
    '\\[', '[', ']', '](', '](/.cf/', '](/.cf/npc/1', '[a](/.cf/npc/1', '@', '\\', '[\\]', ']( ', ']:', ' ', '1', 'a', '<',
  ];
  const texts = units.flatMap((unit) => [
    fill(unit),
    `${fill(unit)}](/.cf/`,
    `[${fill(unit)}](/.cf/npc/1`,
    `](/.cf/${fill(unit)}`,
    `](/.cf/npc/${fill(unit)}`,
    `](${fill(unit)}`,
  ]);

  test.each([
    ['stripMentionLinksToPlainLabel', stripMentionLinksToPlainLabel],
    ['remapMentionIds', (text: string) => remapMentionIds(text, {})],
  ])('%s', (_name, run) => {
    for (const text of texts) {
      const start = performance.now();
      run(text);
      const ms = performance.now() - start;
      if (ms > 250) throw new Error(`${ms.toFixed(0)} ms for ${JSON.stringify(text.slice(0, 20))}…`);
    }
  });

  test('findReferencingSessions', async () => {
    const db = openDatabase(makeTempDataDir()).orm;
    const ts = new Date().toISOString();
    const [camp] = db.insert(campaigns).values({ name: 'Hostile', createdAt: ts, updatedAt: ts }).returning().all();
    const rows = texts.map((recap, i) => ({ campaignId: camp.id, number: i + 1, recap, createdAt: ts, updatedAt: ts }));
    for (const row of rows) db.insert(sessions).values(row).run();
    const start = performance.now();
    await new SessionMentionsService(db).findReferencingSessions(camp.id, 'dm', 'npc', 5);
    expect(performance.now() - start).toBeLessThan(texts.length * 50);
  });
});
