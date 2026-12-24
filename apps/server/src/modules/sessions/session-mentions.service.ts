import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import type { MentionTargetType, Role, SessionBacklink } from '@campfire/schema';
import { DB, type DrizzleDb } from '../../db/db.module';
import { sessions } from '../../db/schema';
import { notDeleted } from '../../common/soft-delete';
import { redactSecrets } from '../../common/redact';

/**
 * @-mention tokens (issues #2218, #739) — a markdown link whose href is the
 * identity-persisted `/.cf/<type>/<id>` form: `[label](/.cf/npc/42)`.
 *
 * Secrecy design (issue #2218 review, second round): a session recap is
 * party-visible text, and what the author writes is exactly what every reader
 * sees — same as every other markdown field on main. There is no write-time
 * normalization and no read-time name resolution here; the label is never
 * rewritten, so search, proposal review/diff, revision history, stale-proposal
 * hashes, and an author's own hand-typed link text all behave exactly as on
 * main. The secrecy work happens ONE level up, at the source: the `@`-mention
 * PICKER (search.service.ts's `mentions()`) only ever offers entities a player
 * can already see, so there is never a hidden name available to insert in the
 * first place. A DM who hand-types or pastes a `/.cf/` link to something
 * hidden still leaks it — exactly as on main, and explicitly out of scope
 * (that's true of every other markdown field already).
 *
 * This file is now just the two things that genuinely need `/.cf/` token
 * parsing, both intentionally free of DB access and bounded, linear-time
 * string work:
 *  - {@link findReferencingSessions}: the "Referenced in sessions" backlink —
 *    matches by href (type+id) only, never by label content.
 *  - {@link remapOrDropMentionLinks}: clone/import's id remap — rewrites a
 *    token's id through the destination campaign's fresh-id map, or (when the
 *    referenced entity wasn't copied — e.g. it was trashed before export)
 *    drops the link and keeps just the label as plain words, so a stale id
 *    can never silently resolve to an unrelated entity on a different server
 *    where ids restart at 1 (issue #2218 review).
 */

const HREF_RE = /^\/\.cf\/([a-z]+)\/(\d+)\)/;
/** A link token's label: any run of non-bracket characters, or a backslash-escaped one. Linear — no nested/ambiguous quantifiers, so no catastrophic backtracking on hostile input (issue #2218 review). */
const MENTION_TOKEN_RE = /\[((?:[^[\]\\]|\\.)*)\]\(\/\.cf\/([a-z]+)\/(\d+)\)/g;

/** Reverses the picker's escaping of `\`, `[`, `]` in a label, for plain-text display. */
function unescapeMentionLabel(label: string): string {
  return label.replace(/\\([\\[\]])/g, '$1');
}

@Injectable()
export class SessionMentionsService {
  constructor(@Inject(DB) private readonly db: DrizzleDb) {}

  /**
   * "Referenced in sessions" backlinks (issue #2218). Matches purely on the
   * href substring `/.cf/<type>/<id>` — never on label content, so it is
   * unaffected by whatever the author actually typed as the label. A plain
   * `RegExp#test` against a bounded `type`/`id` pair is linear in the text
   * length with no backtracking risk (issue #2218 review item 4) — `type` is
   * always one of the fixed `MentionTargetType` enum values, never
   * caller-controlled text. dmSecret is redacted BEFORE the text is scanned,
   * using the same `redactSecrets` gate every other session read applies, so
   * a session mentioned only in dmSecret shows for a DM only.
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

    const redacted = redactSecrets(rows, role);
    // Negative lookahead on a trailing digit stops id=2 from matching inside a
    // stored id=25 token (both start with "/.cf/<type>/2").
    const needle = new RegExp(`/\\.cf/${type}/${id}(?!\\d)`);
    return redacted
      .filter((r) => needle.test(r.recap) || needle.test(r.dmSecret))
      .map((r) => ({ id: r.id, number: r.number, title: r.title }));
  }

  /**
   * Clone/import id remap (issue #2218 review item 5): rewrites a token's id
   * through the destination campaign's fresh-id map for its type. A token
   * whose id has no entry (the referenced entity was deleted before export, or
   * its type wasn't copied) is NOT left with the stale id — on a fresh server
   * ids restart at 1, so an unmapped id could coincidentally name a real,
   * unrelated entity. Instead the link is dropped and the label kept as plain
   * words, so it can never retarget. The label itself (the real name, as
   * typed) is always preserved either way.
   */
  remapOrDropMentionLinks(text: string, idMaps: Partial<Record<string, Map<number, number>>>): string {
    if (!text.includes('](/.cf/')) return text;
    return text.replace(MENTION_TOKEN_RE, (whole, label: string, type: string, idStr: string) => {
      const newId = idMaps[type]?.get(Number(idStr));
      if (newId != null) return `[${label}](/.cf/${type}/${newId})`;
      return unescapeMentionLabel(label);
    });
  }
}

/**
 * Strips every `[label](/.cf/<type>/<id>)` token down to just its (unescaped)
 * label, for a plain-text surface that never renders markdown — a session-list
 * excerpt, a `recap_posted` notification body, or the anonymous public share
 * page (issue #2218 review item 6). No DB access and no secrecy check: the
 * label is exactly what the author already wrote in party-visible text, so
 * this is purely a markdown-to-plain-text step, the same as stripping any
 * other markdown syntax (bold, links, etc.) for a plain-text surface. Callers
 * that cut text to a fixed length (SQL `substr`, an excerpt helper) MUST strip
 * BEFORE truncating, so the cut lands on prose rather than on raw link syntax.
 */
export function stripMentionLinksToPlainLabel(text: string): string {
  if (!text.includes('](/.cf/')) return text;
  return text.replace(MENTION_TOKEN_RE, (_whole, label: string) => unescapeMentionLabel(label));
}
