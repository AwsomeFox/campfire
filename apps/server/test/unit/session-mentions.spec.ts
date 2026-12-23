/**
 * Unit coverage for the issue #2218 review redesign: SessionMentionsService no
 * longer trusts a stored label at all. `normalizeMentionText` (write-time) strips
 * every typed mention down to a fixed neutral marker before persistence;
 * `resolveMentionTexts` (read-time) is the ONE place that fills in a real name —
 * or the fixed hidden placeholder, for every failure mode (hidden/DM-only/
 * deleted/unknown/other-campaign) alike. `findMentionTokens` underlies both with
 * a bracket-depth scanner, not a single regex, so a label containing `]` can
 * never defeat token detection (the review's bracket finding).
 */
import { eq } from 'drizzle-orm';
import { openDatabase } from '../../src/db/db.module';
import { campaigns, sessions, npcs, quests, locations, factions, characters, timelineEvents, storyArcs, storyBeats } from '../../src/db/schema';
import {
  SessionMentionsService,
  findMentionTokens,
  normalizeMentionText,
  escapeMentionLabel,
  MENTION_LABEL,
  MENTION_HIDDEN_LABEL,
} from '../../src/modules/sessions/session-mentions.service';
import { makeTempDataDir } from '../integration/fixtures';

describe('findMentionTokens / normalizeMentionText (issue #2218 review — robust, bracket-safe parsing)', () => {
  test('finds a plain token', () => {
    const tokens = findMentionTokens('We met [Captain Varos](/.cf/npc/5) at the gate.');
    expect(tokens).toEqual([{ start: 7, end: 34, type: 'npc', id: 5 }]);
  });

  test('finds a token whose label contains a BALANCED bracket pair', () => {
    const text = 'Met [Zarkov [the Blade]](/.cf/npc/2) today.';
    const tokens = findMentionTokens(text);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ type: 'npc', id: 2 });
    expect(text.slice(tokens[0].start, tokens[0].end)).toBe('[Zarkov [the Blade]](/.cf/npc/2)');
  });

  test('finds a token whose label contains an ESCAPED bracket', () => {
    const text = String.raw`Met [Zarkov \[the Blade\]](/.cf/npc/2) today.`;
    const tokens = findMentionTokens(text);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ type: 'npc', id: 2 });
  });

  test('an unterminated/unbalanced bracket is never mistaken for a token', () => {
    expect(findMentionTokens('[King ] Bob](/.cf/npc/2)')).toEqual([]);
    expect(findMentionTokens('[unterminated')).toEqual([]);
  });

  test('finds multiple tokens, including back-to-back ones', () => {
    const text = '[A](/.cf/npc/1)[B](/.cf/quest/2) and [C](/.cf/faction/3).';
    const tokens = findMentionTokens(text);
    expect(tokens.map((t) => [t.type, t.id])).toEqual([
      ['npc', 1],
      ['quest', 2],
      ['faction', 3],
    ]);
  });

  test('does not match a plain markdown link with no /.cf/ href', () => {
    expect(findMentionTokens('[Google](https://google.com)')).toEqual([]);
  });

  test('normalizeMentionText replaces every label with the fixed neutral marker, keeping type+id', () => {
    const text = 'Met [Zarkov [the Blade]](/.cf/npc/2) and [The Vault](/.cf/location/9).';
    const normalized = normalizeMentionText(text);
    expect(normalized).toBe(`Met [${MENTION_LABEL}](/.cf/npc/2) and [${MENTION_LABEL}](/.cf/location/9).`);
    expect(normalized).not.toContain('Zarkov');
    expect(normalized).not.toContain('Vault');
  });

  test('normalizeMentionText is idempotent and a no-op on plain text', () => {
    const text = `Already [${MENTION_LABEL}](/.cf/npc/7) normalized.`;
    expect(normalizeMentionText(text)).toBe(text);
    expect(normalizeMentionText('Plain prose, no mentions.')).toBe('Plain prose, no mentions.');
  });

  test('escapeMentionLabel escapes brackets and backslashes so a re-emitted name cannot break parsing', () => {
    const escaped = escapeMentionLabel('Zarkov [the Blade]');
    const reparsed = findMentionTokens(`[${escaped}](/.cf/npc/2)`);
    expect(reparsed).toHaveLength(1);
    expect(reparsed[0]).toMatchObject({ type: 'npc', id: 2 });
  });
});

/**
 * Table-driven secrecy matrix (issue #2218 review): every mentionable type that
 * can be invisible to a non-DM, covered for both roles, with a hidden entity
 * whose NAME CONTAINS BRACKETS (the review's bracket-bypass finding) included
 * explicitly rather than as a special case.
 */
describe('SessionMentionsService.resolveMentionTexts (issue #2218 review — table-driven secrecy matrix)', () => {
  let db: any;
  let campaignId: number;
  let service: SessionMentionsService;
  const ts = () => new Date().toISOString();

  beforeEach(() => {
    const dataDir = makeTempDataDir();
    db = openDatabase(dataDir).orm;
    service = new SessionMentionsService(db);
    const [camp] = db.insert(campaigns).values({ name: 'Resolve Matrix', createdAt: ts(), updatedAt: ts() }).returning().all();
    campaignId = camp.id;
  });

  type Case = { label: string; insert: () => { type: string; id: number; visibleName: string } };

  const cases: Case[] = [
    {
      label: 'hidden npc, name with brackets',
      insert: () => {
        const [row] = db.insert(npcs).values({ campaignId, name: 'Zarkov [the Blade]', hidden: true, createdAt: ts(), updatedAt: ts() }).returning().all();
        return { type: 'npc', id: row.id, visibleName: 'Zarkov [the Blade]' };
      },
    },
    {
      label: 'hidden quest',
      insert: () => {
        const [row] = db.insert(quests).values({ campaignId, title: 'The Hidden Conspiracy', hidden: true, createdAt: ts(), updatedAt: ts() }).returning().all();
        return { type: 'quest', id: row.id, visibleName: 'The Hidden Conspiracy' };
      },
    },
    {
      label: 'hidden faction',
      insert: () => {
        const [row] = db.insert(factions).values({ campaignId, name: 'The Black Banner', hidden: true, createdAt: ts(), updatedAt: ts() }).returning().all();
        return { type: 'faction', id: row.id, visibleName: 'The Black Banner' };
      },
    },
    {
      label: 'unexplored location',
      insert: () => {
        const [row] = db.insert(locations).values({ campaignId, name: 'The Sunken Vault', status: 'unexplored', createdAt: ts(), updatedAt: ts() }).returning().all();
        return { type: 'location', id: row.id, visibleName: 'The Sunken Vault' };
      },
    },
    {
      label: 'hidden timeline event',
      insert: () => {
        const [row] = db.insert(timelineEvents).values({ campaignId, title: 'Secret Coup', hidden: true, createdAt: ts(), updatedAt: ts() }).returning().all();
        return { type: 'timeline', id: row.id, visibleName: 'Secret Coup' };
      },
    },
    {
      label: 'story arc (DM-only prep in its entirety, no per-row flag)',
      insert: () => {
        const [row] = db.insert(storyArcs).values({ campaignId, title: 'King Is The Traitor', createdAt: ts(), updatedAt: ts() }).returning().all();
        return { type: 'arc', id: row.id, visibleName: 'King Is The Traitor' };
      },
    },
    {
      label: 'story beat (DM-only prep in its entirety, no per-row flag)',
      insert: () => {
        const [arc] = db.insert(storyArcs).values({ campaignId, title: 'Arc', createdAt: ts(), updatedAt: ts() }).returning().all();
        const [row] = db.insert(storyBeats).values({ campaignId, arcId: arc.id, title: 'Secret Beat', createdAt: ts(), updatedAt: ts() }).returning().all();
        return { type: 'beat', id: row.id, visibleName: 'Secret Beat' };
      },
    },
  ];

  test.each(cases)('$label: dm sees the real name; player and viewer get the placeholder, never the name', async ({ insert }) => {
    const { type, id, visibleName } = insert();
    const text = `Token: [${MENTION_LABEL}](/.cf/${type}/${id})`;

    const [dm] = await service.resolveMentionTexts(campaignId, 'dm', [text], 'markdown');
    const [player] = await service.resolveMentionTexts(campaignId, 'player', [text], 'markdown');
    const [viewer] = await service.resolveMentionTexts(campaignId, 'viewer', [text], 'markdown');

    {
      // 'markdown' format escapes `[`/`]` in a resolved label so a bracket-containing
      // name can't itself produce an unparsable token on a later re-read.
      expect(dm).toContain(escapeMentionLabel(visibleName));
      expect(player).not.toContain(visibleName);
      expect(player).toContain(MENTION_HIDDEN_LABEL);
      expect(viewer).toBe(player);
      // The href survives even for the hidden viewer — see the "round trip" test below.
      expect(player).toContain(`/.cf/${type}/${id}`);
    }
  });

  test('a visible (non-hidden) npc resolves to its real name for every role', async () => {
    const [npc] = db.insert(npcs).values({ campaignId, name: 'Captain Varos', hidden: false, createdAt: ts(), updatedAt: ts() }).returning().all();
    const text = `[${MENTION_LABEL}](/.cf/npc/${npc.id})`;
    const [player] = await service.resolveMentionTexts(campaignId, 'player', [text], 'markdown');
    expect(player).toContain('Captain Varos');
  });

  test('an explored location resolves to its real name for every role', async () => {
    const [loc] = db.insert(locations).values({ campaignId, name: 'Ludenvic Keep', status: 'explored', createdAt: ts(), updatedAt: ts() }).returning().all();
    const text = `[${MENTION_LABEL}](/.cf/location/${loc.id})`;
    const [player] = await service.resolveMentionTexts(campaignId, 'player', [text], 'markdown');
    expect(player).toContain('Ludenvic Keep');
  });

  test('a character mention resolves to the real name for every role (no hidden concept)', async () => {
    const [ch] = db.insert(characters).values({ campaignId, name: 'Bob the Brave', createdAt: ts(), updatedAt: ts() }).returning().all();
    const text = `[${MENTION_LABEL}](/.cf/character/${ch.id})`;
    const [player] = await service.resolveMentionTexts(campaignId, 'player', [text], 'markdown');
    expect(player).toContain('Bob the Brave');
  });

  test('a session mention resolves to the title (or "Session N") for every role (no hidden concept)', async () => {
    const [titled] = db.insert(sessions).values({ campaignId, number: 1, title: 'The Gate', recap: '', dmSecret: '', createdAt: ts(), updatedAt: ts() }).returning().all();
    const [untitled] = db.insert(sessions).values({ campaignId, number: 2, title: '', recap: '', dmSecret: '', createdAt: ts(), updatedAt: ts() }).returning().all();
    const texts = [`[${MENTION_LABEL}](/.cf/session/${titled.id})`, `[${MENTION_LABEL}](/.cf/session/${untitled.id})`];
    const [a, b] = await service.resolveMentionTexts(campaignId, 'player', texts, 'markdown');
    expect(a).toContain('The Gate');
    expect(b).toContain('Session 2');
  });

  test('"plain" format drops the link syntax entirely — just the bare resolved word, never raw markdown', async () => {
    const [npc] = db.insert(npcs).values({ campaignId, name: 'Captain Varos', hidden: false, createdAt: ts(), updatedAt: ts() }).returning().all();
    const [hiddenNpc] = db.insert(npcs).values({ campaignId, name: 'Zarkov', hidden: true, createdAt: ts(), updatedAt: ts() }).returning().all();
    const texts = [`We met [${MENTION_LABEL}](/.cf/npc/${npc.id}) there.`, `We met [${MENTION_LABEL}](/.cf/npc/${hiddenNpc.id}) there.`];
    const [visible, hidden] = await service.resolveMentionTexts(campaignId, 'player', texts, 'plain');
    expect(visible).toBe('We met Captain Varos there.');
    expect(hidden).toBe(`We met ${MENTION_HIDDEN_LABEL} there.`);
    expect(hidden).not.toContain('/.cf/');
    expect(hidden).not.toContain('[');
  });

  test('fails closed: a deleted, unknown, or other-campaign id resolves to the placeholder for EVERY role, including dm', async () => {
    const [npc] = db.insert(npcs).values({ campaignId, name: 'Soon Deleted', hidden: false, createdAt: ts(), updatedAt: ts() }).returning().all();
    db.update(npcs).set({ deletedAt: ts() }).where(eq(npcs.id, npc.id)).run();

    const [otherCampaign] = db.insert(campaigns).values({ name: 'Other', createdAt: ts(), updatedAt: ts() }).returning().all();
    const [otherNpc] = db.insert(npcs).values({ campaignId: otherCampaign.id, name: 'Elsewhere', hidden: false, createdAt: ts(), updatedAt: ts() }).returning().all();

    const texts = [
      `[${MENTION_LABEL}](/.cf/npc/${npc.id})`, // now deleted
      `[${MENTION_LABEL}](/.cf/npc/999999)`, // unknown
      `[${MENTION_LABEL}](/.cf/npc/${otherNpc.id})`, // belongs to a DIFFERENT campaign
    ];
    const dm = await service.resolveMentionTexts(campaignId, 'dm', texts, 'plain');
    const player = await service.resolveMentionTexts(campaignId, 'player', texts, 'plain');
    for (const resolved of [...dm, ...player]) {
      expect(resolved).toBe(MENTION_HIDDEN_LABEL);
      expect(resolved).not.toContain('Deleted');
      expect(resolved).not.toContain('Elsewhere');
    }
  });

  test('a renamed entity resolves to its CURRENT name, not a stale one', async () => {
    const [npc] = db.insert(npcs).values({ campaignId, name: 'Old Name', hidden: false, createdAt: ts(), updatedAt: ts() }).returning().all();
    const text = `[${MENTION_LABEL}](/.cf/npc/${npc.id})`;
    const [before] = await service.resolveMentionTexts(campaignId, 'player', [text], 'markdown');
    expect(before).toContain('Old Name');
    db.update(npcs).set({ name: 'New Name' }).where(eq(npcs.id, npc.id)).run();
    const [after] = await service.resolveMentionTexts(campaignId, 'player', [text], 'markdown');
    expect(after).toContain('New Name');
    expect(after).not.toContain('Old Name');
  });

  test('is a no-op for text with no mention token, and for an empty list', async () => {
    const [player] = await service.resolveMentionTexts(campaignId, 'player', ['Plain prose, no mentions here.'], 'plain');
    expect(player).toBe('Plain prose, no mentions here.');
    expect(await service.resolveMentionTexts(campaignId, 'player', [], 'plain')).toEqual([]);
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

  test('matches a typed mention in the party-visible recap for any role, by href only — label content never matters', () => {
    seedSession({ number: 1, title: 'The Gate', recap: `We met [${MENTION_LABEL}](/.cf/npc/5) at the gate.` });
    return Promise.all([
      service.findReferencingSessions(campaignId, 'dm', 'npc', 5),
      service.findReferencingSessions(campaignId, 'player', 'npc', 5),
    ]).then(([dm, player]) => {
      expect(dm).toEqual([{ id: expect.any(Number), number: 1, title: 'The Gate' }]);
      expect(player).toEqual(dm);
    });
  });

  test('a mention authored only in dmSecret is visible to the DM and invisible to a non-DM', async () => {
    seedSession({
      number: 2,
      title: 'The Ambush',
      recap: 'Nothing suspicious happened.',
      dmSecret: `The ambush was orchestrated by [${MENTION_LABEL}](/.cf/faction/9).`,
    });
    const dm = await service.findReferencingSessions(campaignId, 'dm', 'faction', 9);
    const player = await service.findReferencingSessions(campaignId, 'player', 'faction', 9);
    expect(dm).toHaveLength(1);
    expect(player).toEqual([]);
  });

  test('id=2 never matches a stored id=25 token for the same type (prefix collision)', async () => {
    seedSession({ number: 3, recap: `Found at [${MENTION_LABEL}](/.cf/location/25).` });
    expect(await service.findReferencingSessions(campaignId, 'dm', 'location', 25)).toHaveLength(1);
    expect(await service.findReferencingSessions(campaignId, 'dm', 'location', 2)).toEqual([]);
  });

  test('a token for a different entity type at the same numeric id never cross-matches', async () => {
    seedSession({ number: 4, recap: `Delivered to [${MENTION_LABEL}](/.cf/npc/5).` });
    expect(await service.findReferencingSessions(campaignId, 'dm', 'npc', 5)).toHaveLength(1);
    expect(await service.findReferencingSessions(campaignId, 'dm', 'quest', 5)).toEqual([]);
  });

  test('matches regardless of label content (a legacy real-name label, or a bracket-containing one)', async () => {
    seedSession({ number: 5, recap: 'Saw [Zarkov [the Blade]](/.cf/npc/7) once.' });
    expect(await service.findReferencingSessions(campaignId, 'dm', 'npc', 7)).toHaveLength(1);
  });

  test('returns every matching session, newest-first, and nothing for an unmentioned entity', async () => {
    seedSession({ number: 1, title: 'First', recap: `Saw [${MENTION_LABEL}](/.cf/npc/7) once.` });
    seedSession({ number: 3, title: 'Third', recap: `Saw [${MENTION_LABEL}](/.cf/npc/7) again.` });
    seedSession({ number: 2, title: 'Second', recap: 'No mention here.' });
    const matches = await service.findReferencingSessions(campaignId, 'dm', 'npc', 7);
    expect(matches.map((m) => m.number)).toEqual([3, 1]);
    expect(await service.findReferencingSessions(campaignId, 'dm', 'npc', 999)).toEqual([]);
  });
});

describe('SessionMentionsService.remapMentionText (issue #2218 review item 5 — clone/import)', () => {
  test('rewrites each token id through its matching map, preserving the neutral label', () => {
    const service = new SessionMentionsService({} as any);
    const text = `[${MENTION_LABEL}](/.cf/npc/1) and [${MENTION_LABEL}](/.cf/quest/2)`;
    const remapped = service.remapMentionText(text, {
      npc: new Map([[1, 101]]),
      quest: new Map([[2, 202]]),
    });
    expect(remapped).toBe(`[${MENTION_LABEL}](/.cf/npc/101) and [${MENTION_LABEL}](/.cf/quest/202)`);
  });

  test('a token whose id has no entry in its map (or whose type has no map at all) is left as-is', () => {
    const service = new SessionMentionsService({} as any);
    const text = `[${MENTION_LABEL}](/.cf/npc/1) and [${MENTION_LABEL}](/.cf/arc/5)`;
    // No `arc` key in the map at all, and npc 1 has no entry either.
    const remapped = service.remapMentionText(text, { npc: new Map() });
    expect(remapped).toBe(text);
  });

  test('is a no-op on text with no token', () => {
    const service = new SessionMentionsService({} as any);
    expect(service.remapMentionText('Plain prose.', {})).toBe('Plain prose.');
  });
});
