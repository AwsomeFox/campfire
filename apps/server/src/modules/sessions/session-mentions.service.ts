import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { MentionTargetType, Role, SessionBacklink } from '@campfire/schema';
import { DB, type DrizzleDb } from '../../db/db.module';
import { sessions, npcs, quests, locations, factions } from '../../db/schema';
import { notDeleted } from '../../common/soft-delete';
import { redactSecrets } from '../../common/redact';

/**
 * The typed-mention types whose VISIBILITY can differ by role and that
 * {@link SessionMentionsService.redactHiddenMentions} therefore checks. `character`
 * and `session` carry no hidden/secrecy flag (every member sees every character
 * and session), so a mention of either is never redacted. `timeline`/`arc`/`beat`
 * mentions are a known, separate gap — see the doc comment on `redactHiddenMentions`.
 */
const REDACTION_CHECKED_TYPES = ['npc', 'quest', 'location', 'faction'] as const;
type RedactionCheckedType = (typeof REDACTION_CHECKED_TYPES)[number];

// Matches the exact authoring form the web mention picker/renderer use (issue #739):
// a markdown link whose href is the typed `/.cf/<type>/<id>` token. The label capture
// is intentionally unused in the replacement — it is exactly the text this function
// must be able to suppress.
const MENTION_TOKEN_RE = /\[([^\]]*)\]\(\/\.cf\/(npc|quest|location|faction)\/(\d+)\)/g;

/** Generic, non-identifying stand-in for a mention the caller's role may not resolve. */
const REDACTED_MENTION_PLACEHOLDER = '*(a hidden reference)*';

/**
 * "Referenced in sessions" backlinks (issue #2218) — the reverse of a session
 * recap's typed `@`-mention. A quest/npc/faction/location/character detail
 * read attaches the sessions whose authored text contains the SAME
 * identity-persisted `/.cf/<type>/<id>` token the web mention picker and
 * Markdown renderer use (issue #739) — never a name match, so a rename never
 * drops or retargets a backlink, and two same-named entities are never
 * conflated.
 *
 * Deliberately a standalone leaf service (no other module imported, DB only)
 * rather than depending on SessionsService/SessionsModule: Npcs/Factions/
 * Locations/Characters/Quests already sit underneath EncountersModule in the
 * module graph (EncountersModule imports CharactersModule and, via
 * forwardRef, QuestsModule), and SessionsModule itself imports
 * EncountersModule — so importing the full SessionsModule into any of those
 * five modules would close a new circular-import cycle. This service has no
 * such edges, so any of them can import SessionMentionsModule safely.
 *
 * Secrecy: dmSecret is redacted BEFORE the text is scanned, using the exact
 * same `redactSecrets` gate every other session read applies — so a non-DM
 * caller never learns that a DM-only session note mentions this entity, and a
 * DM reviewing dmSecret-authored mentions sees them as intended.
 */
@Injectable()
export class SessionMentionsService {
  constructor(@Inject(DB) private readonly db: DrizzleDb) {}

  async findReferencingSessions(
    campaignId: number,
    role: Role,
    type: MentionTargetType,
    id: number,
  ): Promise<SessionBacklink[]> {
    const rows = await this.db
      .select({
        id: sessions.id,
        number: sessions.number,
        title: sessions.title,
        recap: sessions.recap,
        dmSecret: sessions.dmSecret,
      })
      .from(sessions)
      .where(and(eq(sessions.campaignId, campaignId), notDeleted(sessions.deletedAt)))
      .orderBy(desc(sessions.number));

    const redacted = redactSecrets(rows, role);
    // Negative lookahead on a trailing digit stops id=2 from matching inside a
    // stored id=25 token (both start with "/.cf/<type>/2"); `type` is always one
    // of the fixed MentionTargetType enum values, never caller-controlled text.
    const needle = new RegExp(`/\\.cf/${type}/${id}(?!\\d)`);
    return redacted
      .filter((r) => needle.test(r.recap) || needle.test(r.dmSecret))
      .map((r) => ({ id: r.id, number: r.number, title: r.title }));
  }

  /**
   * Scrubs typed `@`-mentions of a hidden npc/quest/faction/location (or an
   * unexplored location) out of party-visible text before it reaches a non-DM
   * (issue #2218 review). Session `recap` is free text the DM authors and any
   * member may read; nothing stops the DM from @-mentioning an entity that is
   * ITSELF hidden from players — e.g. `We met [Vex the Assassin](/.cf/npc/42)`
   * where NPC 42 is `hidden: true`. The web renderer already drops the dead
   * anchor for a target absent from the viewer's role-filtered mention list, but
   * it does so by falling back to the AUTHORED LABEL text — which is typically
   * the entity's real name, since the mention picker inserts `target.name`. That
   * fallback is correct for a renamed/deleted target (nothing secret survives a
   * delete), but wrong for a hidden one: the real name would reach a non-DM
   * browser in the raw `recap` string regardless of how the client renders it,
   * violating the server-enforced-secrecy invariant. This redacts the SOURCE
   * text server-side instead, so the name never leaves the server for a role
   * that cannot see that entity.
   *
   * Batched across every text passed in (one bounded query per checked type,
   * not one per session) and is a no-op for a `dm` caller or for text with no
   * token at all. `character`/`session` mentions are never redacted (no hidden
   * concept); a `timeline`/`arc`/`beat` mention is a known follow-up gap — see
   * the module doc comment.
   */
  async redactHiddenMentions(campaignId: number, role: Role, texts: readonly string[]): Promise<string[]> {
    if (role === 'dm') return [...texts];

    const idsByType: Record<RedactionCheckedType, Set<number>> = {
      npc: new Set(),
      quest: new Set(),
      location: new Set(),
      faction: new Set(),
    };
    for (const text of texts) {
      if (!text) continue;
      for (const match of text.matchAll(MENTION_TOKEN_RE)) {
        const type = match[2] as RedactionCheckedType;
        idsByType[type].add(Number(match[3]));
      }
    }
    if (REDACTION_CHECKED_TYPES.every((type) => idsByType[type].size === 0)) return [...texts];

    const hiddenKeys = new Set<string>();
    const [hiddenNpcs, hiddenQuests, hiddenFactions, unexploredLocations] = await Promise.all([
      idsByType.npc.size
        ? this.db
            .select({ id: npcs.id })
            .from(npcs)
            .where(and(eq(npcs.campaignId, campaignId), inArray(npcs.id, [...idsByType.npc]), eq(npcs.hidden, true)))
        : [],
      idsByType.quest.size
        ? this.db
            .select({ id: quests.id })
            .from(quests)
            .where(and(eq(quests.campaignId, campaignId), inArray(quests.id, [...idsByType.quest]), eq(quests.hidden, true)))
        : [],
      idsByType.faction.size
        ? this.db
            .select({ id: factions.id })
            .from(factions)
            .where(
              and(eq(factions.campaignId, campaignId), inArray(factions.id, [...idsByType.faction]), eq(factions.hidden, true)),
            )
        : [],
      idsByType.location.size
        ? this.db
            .select({ id: locations.id })
            .from(locations)
            .where(
              and(
                eq(locations.campaignId, campaignId),
                inArray(locations.id, [...idsByType.location]),
                eq(locations.status, 'unexplored'),
              ),
            )
        : [],
    ]);
    for (const r of hiddenNpcs) hiddenKeys.add(`npc:${r.id}`);
    for (const r of hiddenQuests) hiddenKeys.add(`quest:${r.id}`);
    for (const r of hiddenFactions) hiddenKeys.add(`faction:${r.id}`);
    for (const r of unexploredLocations) hiddenKeys.add(`location:${r.id}`);
    if (hiddenKeys.size === 0) return [...texts];

    return texts.map((text) =>
      text
        ? text.replace(MENTION_TOKEN_RE, (full, _label, type, idStr) =>
            hiddenKeys.has(`${type}:${idStr}`) ? REDACTED_MENTION_PLACEHOLDER : full,
          )
        : text,
    );
  }
}
