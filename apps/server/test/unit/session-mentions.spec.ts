/**
 * Unit coverage for SessionMentionsService (issue #2218) — "Referenced in sessions"
 * backlinks, the reverse of a session recap's typed `/.cf/<type>/<id>` @-mention.
 *
 * Three invariants a source scan cannot confirm:
 *  1. Secrecy — a mention authored only in dmSecret must be invisible to a non-DM
 *     caller, and visible to a DM. `redactSecrets` is applied BEFORE the text scan,
 *     so this also proves the scan never second-guesses that redaction.
 *  2. Identity match, not substring collision — id=2 must not match inside a stored
 *     id=25 token (both start with the same `/.cf/npc/2` prefix), and a token for a
 *     different TYPE at the same numeric id must not cross-match.
 *  3. Shape — the result carries the session's id/number/title, newest-first.
 */
import { openDatabase } from '../../src/db/db.module';
import { campaigns, sessions, npcs, quests, locations, factions } from '../../src/db/schema';
import { SessionMentionsService } from '../../src/modules/sessions/session-mentions.service';
import { makeTempDataDir } from '../integration/fixtures';

describe('SessionMentionsService.findReferencingSessions (issue #2218)', () => {
  let db: any;
  let campaignId: number;
  let service: SessionMentionsService;

  beforeEach(() => {
    const dataDir = makeTempDataDir();
    db = openDatabase(dataDir).orm;
    service = new SessionMentionsService(db);
    const ts = new Date().toISOString();
    const [camp] = db
      .insert(campaigns)
      .values({ name: 'Mentions Test', createdAt: ts, updatedAt: ts })
      .returning()
      .all();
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

  test('matches a typed mention in the party-visible recap for any role', async () => {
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
    const viewer = await service.findReferencingSessions(campaignId, 'viewer', 'faction', 9);

    expect(dm).toHaveLength(1);
    expect(dm[0].title).toBe('The Ambush');
    expect(player).toEqual([]);
    expect(viewer).toEqual([]);
  });

  test('id=2 never matches a stored id=25 token for the same type (prefix collision)', async () => {
    seedSession({ number: 3, recap: 'Found at [Ludenvic Keep](/.cf/location/25).' });

    const matches25 = await service.findReferencingSessions(campaignId, 'dm', 'location', 25);
    const matches2 = await service.findReferencingSessions(campaignId, 'dm', 'location', 2);

    expect(matches25).toHaveLength(1);
    expect(matches2).toEqual([]);
  });

  test('a token for a different entity type at the same numeric id never cross-matches', async () => {
    seedSession({ number: 4, recap: 'Delivered to [the Quartermaster](/.cf/npc/5).' });

    const npcMatch = await service.findReferencingSessions(campaignId, 'dm', 'npc', 5);
    const questMatch = await service.findReferencingSessions(campaignId, 'dm', 'quest', 5);

    expect(npcMatch).toHaveLength(1);
    expect(questMatch).toEqual([]);
  });

  test('returns every matching session, newest-first, and nothing for an unmentioned entity', async () => {
    seedSession({ number: 1, title: 'First', recap: 'Saw [Vex](/.cf/npc/7) once.' });
    seedSession({ number: 3, title: 'Third', recap: 'Saw [Vex](/.cf/npc/7) again.' });
    seedSession({ number: 2, title: 'Second', recap: 'No mention here.' });

    const matches = await service.findReferencingSessions(campaignId, 'dm', 'npc', 7);
    expect(matches.map((m) => m.number)).toEqual([3, 1]);

    const none = await service.findReferencingSessions(campaignId, 'dm', 'npc', 999);
    expect(none).toEqual([]);
  });
});

describe('SessionMentionsService.redactHiddenMentions (issue #2218 review — hidden-entity leak via recap text)', () => {
  let db: any;
  let campaignId: number;
  let service: SessionMentionsService;

  beforeEach(() => {
    const dataDir = makeTempDataDir();
    db = openDatabase(dataDir).orm;
    service = new SessionMentionsService(db);
    const ts = new Date().toISOString();
    const [camp] = db.insert(campaigns).values({ name: 'Redaction Test', createdAt: ts, updatedAt: ts }).returning().all();
    campaignId = camp.id;
  });

  function seedNpc(hidden: boolean) {
    const ts = new Date().toISOString();
    const [row] = db
      .insert(npcs)
      .values({ campaignId, name: 'Vex the Assassin', hidden, createdAt: ts, updatedAt: ts })
      .returning()
      .all();
    return row.id as number;
  }

  function seedQuest(hidden: boolean) {
    const ts = new Date().toISOString();
    const [row] = db
      .insert(quests)
      .values({ campaignId, title: 'The Hidden Conspiracy', hidden, createdAt: ts, updatedAt: ts })
      .returning()
      .all();
    return row.id as number;
  }

  function seedLocation(status: 'unexplored' | 'explored') {
    const ts = new Date().toISOString();
    const [row] = db
      .insert(locations)
      .values({ campaignId, name: 'The Sunken Vault', status, createdAt: ts, updatedAt: ts })
      .returning()
      .all();
    return row.id as number;
  }

  function seedFaction(hidden: boolean) {
    const ts = new Date().toISOString();
    const [row] = db
      .insert(factions)
      .values({ campaignId, name: 'The Black Banner', hidden, createdAt: ts, updatedAt: ts })
      .returning()
      .all();
    return row.id as number;
  }

  test('dm sees the real name; player and viewer get a generic placeholder, never the typed label', async () => {
    const npcId = seedNpc(true);
    const text = `We met [Vex the Assassin](/.cf/npc/${npcId}) at the gate.`;

    const [dm] = await service.redactHiddenMentions(campaignId, 'dm', [text]);
    const [player] = await service.redactHiddenMentions(campaignId, 'player', [text]);
    const [viewer] = await service.redactHiddenMentions(campaignId, 'viewer', [text]);

    expect(dm).toBe(text);
    expect(player).not.toContain('Vex the Assassin');
    expect(player).not.toContain(`/.cf/npc/${npcId}`);
    expect(viewer).toBe(player);
  });

  test('a visible (non-hidden) npc mention is left exactly as authored for every role', async () => {
    const npcId = seedNpc(false);
    const text = `We met [Captain Varos](/.cf/npc/${npcId}) at the gate.`;

    const [player] = await service.redactHiddenMentions(campaignId, 'player', [text]);

    expect(player).toBe(text);
  });

  test('redacts a hidden quest, an unexplored location, and a hidden faction the same way', async () => {
    const questId = seedQuest(true);
    const locationId = seedLocation('unexplored');
    const factionId = seedFaction(true);
    const text =
      `Quest: [The Hidden Conspiracy](/.cf/quest/${questId}). ` +
      `Found at [The Sunken Vault](/.cf/location/${locationId}). ` +
      `Backed by [The Black Banner](/.cf/faction/${factionId}).`;

    const [player] = await service.redactHiddenMentions(campaignId, 'player', [text]);

    expect(player).not.toContain('The Hidden Conspiracy');
    expect(player).not.toContain('The Sunken Vault');
    expect(player).not.toContain('The Black Banner');
    expect(player).not.toContain('/.cf/');
  });

  test('an explored location mention is never redacted', async () => {
    const locationId = seedLocation('explored');
    const text = `We arrived at [Ludenvic Keep](/.cf/location/${locationId}).`;

    const [player] = await service.redactHiddenMentions(campaignId, 'player', [text]);

    expect(player).toBe(text);
  });

  test('is a no-op for text with no mention token, and for an empty list', async () => {
    const [player] = await service.redactHiddenMentions(campaignId, 'player', ['Plain prose, no mentions here.']);
    expect(player).toBe('Plain prose, no mentions here.');
    expect(await service.redactHiddenMentions(campaignId, 'player', [])).toEqual([]);
  });
});
