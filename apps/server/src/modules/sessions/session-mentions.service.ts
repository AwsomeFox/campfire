import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import type { MentionTargetType, Role, SessionBacklink } from '@campfire/schema';
import { DB, type DrizzleDb } from '../../db/db.module';
import { sessions } from '../../db/schema';
import { notDeleted } from '../../common/soft-delete';
import { redactSecrets } from '../../common/redact';

/**
 * Mentions in session text (issues #2218, #739): a Markdown link to
 * `/.cf/<type>/<id>`, such as `[Captain Varos](/.cf/npc/42)`.
 *
 * A recap is party-visible text. It is stored, and returned to every reader,
 * exactly as written. Keeping hidden names out of it is the picker's job: see
 * SearchService.mentions() and MarkdownEditor.tsx.
 *
 * Markdown labels are deliberately not parsed here. Only the address part of a
 * link is matched, so odd labels, titles and brackets need no special cases.
 */

/** Old id -> new id, per mention type. */
export type MentionIdMaps = Partial<Record<string, ReadonlyMap<number, number>>>;

/**
 * The address of a mention in link position: right after `](` or, for a
 * reference definition, `]:`, optionally inside `<...>`. A longer path or an
 * ordinary web address does not match. Every match attempt starts at a literal
 * `](` or `]:` and stops at the next `]`, so the cost is linear in the text length.
 */
const MENTION_ADDRESS_RE = /(\][(:]\s*<?\/\.cf\/([a-z]+)\/)(\d+)(?=[)\s>]|$)/g;

/**
 * Clone/import: point each mention at the copied entity. An id without a copy
 * (its entity was in the trash, say) becomes 0, which no entity ever has, so it
 * cannot land on an unrelated entity; the page then shows the plain label.
 * Nothing but the id changes.
 */
export function remapMentionIds(text: string, idMaps: MentionIdMaps): string {
  return text.replace(
    MENTION_ADDRESS_RE,
    (_match, address: string, type: string, id: string) => `${address}${idMaps[type]?.get(Number(id)) ?? 0}`,
  );
}

function mentions(text: string, type: MentionTargetType, id: number): boolean {
  for (const match of text.matchAll(MENTION_ADDRESS_RE)) {
    if (match[2] === type && Number(match[3]) === id) return true;
  }
  return false;
}

/**
 * Plain-text excerpts: replace each link the picker writes with its label. Other
 * link forms are left as written. The first alternative steps over escaped
 * characters, so an escaped `\[` never starts a link; as a label also cannot
 * contain an unescaped bracket, no two attempts scan the same text (linear cost).
 */
export function stripMentionLinksToPlainLabel(text: string): string {
  return text.replace(
    /\\.|\[((?:[^[\]\\]|\\.)*)\]\(\/\.cf\/[a-z]+\/\d+\)/g,
    (match, label: string | undefined) => (label === undefined ? match : label.replace(/\\([\\[\]])/g, '$1')),
  );
}

@Injectable()
export class SessionMentionsService {
  constructor(@Inject(DB) private readonly db: DrizzleDb) {}

  /**
   * "Referenced in sessions": the sessions whose text mentions this entity, newest
   * first. dmSecret is redacted BEFORE the text is scanned, so a mention that is
   * only in the DM's secret text is reported to a DM only.
   */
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

    return redactSecrets(rows, role)
      .filter((r) => mentions(r.recap, type, id) || mentions(r.dmSecret, type, id))
      .map((r) => ({ id: r.id, number: r.number, title: r.title }));
  }
}
