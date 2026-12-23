import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { MentionTargetType, Role, SessionBacklink } from '@campfire/schema';
import { DB, type DrizzleDb } from '../../db/db.module';
import { sessions, npcs, quests, locations, factions, characters, timelineEvents, storyArcs, storyBeats } from '../../db/schema';
import { notDeleted } from '../../common/soft-delete';
import { redactSecrets } from '../../common/redact';

/**
 * @-mention tokens (issues #2218, #739) — a markdown link whose href is the
 * identity-persisted `/.cf/<type>/<id>` form: `[label](/.cf/npc/42)`.
 *
 * Secrecy redesign (issue #2218 review). The original design stored the
 * entity's REAL NAME as the link label and redacted it on specific read paths
 * after the fact. That missed paths by construction — any read the developer
 * forgot to wire leaked the name verbatim, and a label containing `]` broke
 * the regex that located the token at all. This file now enforces the
 * opposite invariant: the stored label is NEVER a name.
 *
 *   - WRITE time (`normalizeMentionText`, pure/sync, no DB): replaces every
 *     token's label with the fixed neutral marker {@link MENTION_LABEL},
 *     keeping only the type+id. Called wherever session `recap` text is
 *     persisted — direct create/update, proposal payload/snapshot capture,
 *     revision restore, clone/import. A name is never written to the table.
 *   - READ time (`resolveMentionTexts`, async, one DB round trip per type):
 *     looks up each token's CURRENT name and the viewer's role-appropriate
 *     visibility, and substitutes either the real name (visible) or the
 *     fixed placeholder {@link MENTION_HIDDEN_LABEL} (hidden/DM-only/
 *     deleted/unknown/other-campaign — all "fail closed" to the same
 *     placeholder). A caller that never resolves at all still only ever
 *     sees the neutral marker, never a name — safe by default.
 *
 * `findMentionTokens` parses token boundaries with a bracket-depth counter,
 * not a single regex, so a label containing `]` (balanced or, via `\]`,
 * escaped) never breaks token detection — the issue #2218 review's bracket
 * finding. `escapeMentionLabel` escapes `[`/`]`/`\` in a RESOLVED name before
 * it is written back as a label, so a current entity name containing those
 * characters can't itself produce an unparsable token on the next read.
 */
export const MENTION_LABEL = 'mention';
export const MENTION_HIDDEN_LABEL = 'a hidden reference';

export interface MentionToken {
  /** Index of the token's opening `[`. */
  start: number;
  /** Index immediately after the token's closing `)`. */
  end: number;
  type: string;
  id: number;
}

const HREF_RE = /^\/\.cf\/([a-z]+)\/(\d+)\)/;

/**
 * Scans `text` for `[label](/.cf/<type>/<id>)` tokens with a bracket-depth
 * counter instead of a single regex, so a label containing a balanced `[...]`
 * or an escaped `\]`/`\[` never breaks token detection (issue #2218 review).
 * The label's own content is never inspected by this function — callers that
 * need it read `text.slice(start + 1, labelEnd)` themselves; both current
 * callers (normalize, remap) discard it entirely.
 */
export function findMentionTokens(text: string): MentionToken[] {
  const tokens: MentionToken[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '[') continue;
    let depth = 1;
    let j = i + 1;
    for (; j < text.length; j++) {
      const ch = text[j];
      if (ch === '\\') {
        j++; // skip the escaped character, whatever it is
        continue;
      }
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) break;
      }
    }
    if (j >= text.length || text[j] !== ']') continue; // unterminated — not a token
    const labelEnd = j;
    if (text[labelEnd + 1] !== '(') continue;
    const m = HREF_RE.exec(text.slice(labelEnd + 2));
    if (!m) continue;
    const end = labelEnd + 2 + m[0].length;
    tokens.push({ start: i, end, type: m[1], id: Number(m[2]) });
    i = end - 1; // resume scanning right after this token
  }
  return tokens;
}

/** Escapes `\`, `[`, `]` so a resolved name can't itself break token parsing on a later read. */
export function escapeMentionLabel(label: string): string {
  return label.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

/** Rebuilds `text` by replacing each found token's span with `render(token)`. */
function rewriteTokens(text: string, tokens: MentionToken[], render: (token: MentionToken) => string): string {
  if (tokens.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const token of tokens) {
    out += text.slice(cursor, token.start);
    out += render(token);
    cursor = token.end;
  }
  out += text.slice(cursor);
  return out;
}

/**
 * WRITE-TIME normalization (issue #2218 review item 1): discards whatever
 * label the client sent — a real name, a resolved placeholder the viewer saw,
 * anything — and replaces it with the fixed neutral marker, keeping only
 * type+id. Pure and synchronous (no DB access): call it wherever session
 * `recap` text is about to be persisted (create, update, proposal payload and
 * snapshot capture, revision restore, clone/import). Idempotent — normalizing
 * already-normalized text is a no-op.
 */
export function normalizeMentionText(text: string): string {
  const tokens = findMentionTokens(text);
  return rewriteTokens(text, tokens, (t) => `[${MENTION_LABEL}](/.cf/${t.type}/${t.id})`);
}

@Injectable()
export class SessionMentionsService {
  constructor(@Inject(DB) private readonly db: DrizzleDb) {}

  /**
   * "Referenced in sessions" backlinks (issue #2218). Matches purely on the
   * href substring `/.cf/<type>/<id>` — never on label content — so this is
   * unaffected by whatever the label currently says (name, neutral marker, or
   * legacy pre-#2218-review text). dmSecret is redacted BEFORE the text is
   * scanned, using the same `redactSecrets` gate every other session read
   * applies.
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
    // stored id=25 token (both start with "/.cf/<type>/2"); `type` is always one
    // of the fixed MentionTargetType enum values, never caller-controlled text.
    const needle = new RegExp(`/\\.cf/${type}/${id}(?!\\d)`);
    return redacted
      .filter((r) => needle.test(r.recap) || needle.test(r.dmSecret))
      .map((r) => ({ id: r.id, number: r.number, title: r.title }));
  }

  /**
   * READ-TIME resolution (issue #2218 review item 2): for each `/.cf/<type>/<id>`
   * token found in `texts`, resolves the CURRENT name for a visible entity, or
   * {@link MENTION_HIDDEN_LABEL} for one that is hidden/DM-only/deleted/unknown/
   * from another campaign — every failure mode collapses to the same safe
   * placeholder ("fail closed"). `format: 'markdown'` keeps the token as a link
   * (`[label](/.cf/type/id)`, label escaped) so the href survives a read→edit→
   * propose round trip even when the viewer only ever saw the placeholder —
   * preserving the mention and its backlink across an edit the viewer could not
   * have deliberately destroyed. `format: 'plain'` drops the link syntax
   * entirely and leaves just the bare label text, for a plain-text surface
   * (excerpt, notification, search snippet, dashboard) that never renders
   * markdown. Callers MUST resolve before truncating or before matching a
   * search query — scrubbing after either lets a cut-off or unmatched-but-
   * present token slip through, or lets a hit on raw hidden text confirm an
   * entity's existence (issue #2218 review).
   */
  async resolveMentionTexts(
    campaignId: number,
    role: Role,
    texts: readonly string[],
    format: 'markdown' | 'plain',
  ): Promise<string[]> {
    const perText = texts.map((t) => (t ? findMentionTokens(t) : []));
    const idsByType = new Map<string, Set<number>>();
    for (const tokens of perText) {
      for (const tok of tokens) {
        const set = idsByType.get(tok.type) ?? new Set<number>();
        set.add(tok.id);
        idsByType.set(tok.type, set);
      }
    }
    if (idsByType.size === 0) return [...texts];

    const isDm = role === 'dm';
    // `${type}:${id}` -> display name, present only when VISIBLE to this role.
    const visibleNames = new Map<string, string>();

    const npcIds = [...(idsByType.get('npc') ?? [])];
    if (npcIds.length) {
      const rows = await this.db
        .select({ id: npcs.id, name: npcs.name, hidden: npcs.hidden })
        .from(npcs)
        .where(and(eq(npcs.campaignId, campaignId), inArray(npcs.id, npcIds), notDeleted(npcs.deletedAt)));
      for (const r of rows) if (isDm || !r.hidden) visibleNames.set(`npc:${r.id}`, r.name);
    }
    const questIds = [...(idsByType.get('quest') ?? [])];
    if (questIds.length) {
      const rows = await this.db
        .select({ id: quests.id, title: quests.title, hidden: quests.hidden })
        .from(quests)
        .where(and(eq(quests.campaignId, campaignId), inArray(quests.id, questIds), notDeleted(quests.deletedAt)));
      for (const r of rows) if (isDm || !r.hidden) visibleNames.set(`quest:${r.id}`, r.title);
    }
    const factionIds = [...(idsByType.get('faction') ?? [])];
    if (factionIds.length) {
      const rows = await this.db
        .select({ id: factions.id, name: factions.name, hidden: factions.hidden })
        .from(factions)
        .where(and(eq(factions.campaignId, campaignId), inArray(factions.id, factionIds), notDeleted(factions.deletedAt)));
      for (const r of rows) if (isDm || !r.hidden) visibleNames.set(`faction:${r.id}`, r.name);
    }
    const locationIds = [...(idsByType.get('location') ?? [])];
    if (locationIds.length) {
      const rows = await this.db
        .select({ id: locations.id, name: locations.name, status: locations.status })
        .from(locations)
        .where(and(eq(locations.campaignId, campaignId), inArray(locations.id, locationIds), notDeleted(locations.deletedAt)));
      for (const r of rows) if (isDm || r.status !== 'unexplored') visibleNames.set(`location:${r.id}`, r.name);
    }
    const characterIds = [...(idsByType.get('character') ?? [])];
    if (characterIds.length) {
      // No hidden concept — a party roster NAME is never secret (only sheet detail is gated).
      const rows = await this.db
        .select({ id: characters.id, name: characters.name })
        .from(characters)
        .where(and(eq(characters.campaignId, campaignId), inArray(characters.id, characterIds), notDeleted(characters.deletedAt)));
      for (const r of rows) visibleNames.set(`character:${r.id}`, r.name);
    }
    const sessionIds = [...(idsByType.get('session') ?? [])];
    if (sessionIds.length) {
      // No hidden concept — every member can already see every session.
      const rows = await this.db
        .select({ id: sessions.id, title: sessions.title, number: sessions.number })
        .from(sessions)
        .where(and(eq(sessions.campaignId, campaignId), inArray(sessions.id, sessionIds), notDeleted(sessions.deletedAt)));
      for (const r of rows) visibleNames.set(`session:${r.id}`, r.title.trim() || `Session ${r.number}`);
    }
    const timelineIds = [...(idsByType.get('timeline') ?? [])];
    if (timelineIds.length) {
      const rows = await this.db
        .select({ id: timelineEvents.id, title: timelineEvents.title, hidden: timelineEvents.hidden })
        .from(timelineEvents)
        .where(and(eq(timelineEvents.campaignId, campaignId), inArray(timelineEvents.id, timelineIds), notDeleted(timelineEvents.deletedAt)));
      for (const r of rows) if (isDm || !r.hidden) visibleNames.set(`timeline:${r.id}`, r.title);
    }
    // Story arcs/beats are DM-only prep in their entirety (no per-row visibility flag) —
    // never resolved to a name for a non-DM viewer, so skip the lookup for that role.
    const arcIds = [...(idsByType.get('arc') ?? [])];
    if (isDm && arcIds.length) {
      const rows = await this.db
        .select({ id: storyArcs.id, title: storyArcs.title })
        .from(storyArcs)
        .where(and(eq(storyArcs.campaignId, campaignId), inArray(storyArcs.id, arcIds), notDeleted(storyArcs.deletedAt)));
      for (const r of rows) visibleNames.set(`arc:${r.id}`, r.title);
    }
    const beatIds = [...(idsByType.get('beat') ?? [])];
    if (isDm && beatIds.length) {
      const rows = await this.db
        .select({ id: storyBeats.id, title: storyBeats.title })
        .from(storyBeats)
        .where(and(eq(storyBeats.campaignId, campaignId), inArray(storyBeats.id, beatIds), notDeleted(storyBeats.deletedAt)));
      for (const r of rows) visibleNames.set(`beat:${r.id}`, r.title);
    }

    const render =
      format === 'plain'
        ? (t: MentionToken) => visibleNames.get(`${t.type}:${t.id}`) ?? MENTION_HIDDEN_LABEL
        : (t: MentionToken) => {
            const name = visibleNames.get(`${t.type}:${t.id}`);
            const label = name !== undefined ? escapeMentionLabel(name) : MENTION_HIDDEN_LABEL;
            return `[${label}](/.cf/${t.type}/${t.id})`;
          };

    return texts.map((text, i) => (perText[i].length === 0 ? text : rewriteTokens(text, perText[i], render)));
  }

  /**
   * CLONE/IMPORT id remap (issue #2218 review item 5): rewrites every token's
   * id through the matching per-type map (old id -> new id in the destination
   * campaign). A token whose id has no entry in its map (nothing was cloned/
   * imported for it) is left as-is — it will simply fail to resolve in the new
   * campaign and {@link resolveMentionTexts} already fails that closed to the
   * placeholder for every role, so this is safe even when a type's map is
   * omitted entirely. The label is irrelevant here (clone/import always calls
   * this on already-normalized `recap` text, and it is thrown away as part of
   * rewriting the token regardless).
   */
  remapMentionText(text: string, idMaps: Partial<Record<string, Map<number, number>>>): string {
    const tokens = findMentionTokens(text);
    if (tokens.length === 0) return text;
    return rewriteTokens(text, tokens, (t) => {
      const newId = idMaps[t.type]?.get(t.id);
      return `[${MENTION_LABEL}](/.cf/${t.type}/${newId ?? t.id})`;
    });
  }
}
