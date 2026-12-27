import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { AiGenerationProvenance, CharacterEntriesUpdate } from '@campfire/schema';
import type { EntityType, Proposal, ProposalAction, Role } from '@campfire/schema';
import { DB, type DrizzleDb } from '../../db/db.module';
import { proposals, quests, npcs, locations, sessions, characters, factions, storyArcs, storyBeats, auditLog, ruleEntries, timelineEvents } from '../../db/schema';
import { nowIso } from '../../common/time';
import { staleWrite } from '../../common/stale-write';
import { fromJsonText, toJsonText } from '../../common/json';
import { notDeleted } from '../../common/soft-delete';
import { isVisibleTo } from '../../common/redact';
import { LINKED_THINGS, anchorNamesFor, withoutUnseenLinks } from '../../common/anchor-visibility';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { auditActor } from '../../common/user.types';
import type { RequestUser } from '../../common/user.types';
// Pure row->domain mappers only (NOT the injectable services) — importing these
// creates no Nest module cycle, and keeps the snapshot shape exactly in sync
// with what each entity's read endpoints return.
import { toDomain as questToDomain } from '../quests/quests.service';
import { toDomain as npcToDomain } from '../npcs/npcs.service';
import { toDomain as locationToDomain } from '../locations/locations.service';
import { toDomain as sessionToDomain } from '../sessions/sessions.service';
import { toDomain as characterToDomain } from '../characters/characters.service';
import { entriesLeftOut, keepUnnamedEntries, notOnSheet, type SheetEntry } from '../characters/sheet-entries';
import { toEventDomain as timelineEventToDomain } from '../timeline/timeline.service';
import { isSnapshotHiddenFromNonDm, projectProposals, redactProposalRecord } from './proposal-projection';
import { hashProposalSnapshot } from './proposal-snapshot';
import { turnsOfProposals } from '../ai-driver/ai-driver-transcript.service';

// The entity types that can be filed as a proposal. Co-DM authoring (issue #313) added
// `encounter` and `map`: a co-DM draft never writes canon directly, so those two must
// be proposable for the AI to author them. Both are create-only in v1 and, on approve,
// run the deterministic generator (#304/#306) from the (seeded) params in the payload —
// their proposals carry generate params, not a persisted row. `map` is not one of the
// note-pin EntityTypes (a map is an attachment, not an entity table), so this union is
// standalone rather than derived from EntityType. Factions (issue #1056) are also
// proposable for Co-DM drafting and are create-only in v1 (direct faction writes remain
// DM-gated; the proposal queue is the co-DM intermediary).
export type ProposableEntityType = Exclude<EntityType, 'campaign'> | 'map' | 'story_arc' | 'story_beat' | 'timeline_event' | 'rule_entry';
type ProposalTx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type ProposalDb = DrizzleDb | ProposalTx;
type ProposalAttribution = {
  proposer: string;
  proposerUserId?: string;
  proposerToken?: string | null;
  generationProvenance?: AiGenerationProvenance | null;
};

const PROPOSABLE_ENTITY_TYPES: ProposableEntityType[] = ['quest', 'npc', 'location', 'session', 'character', 'encounter', 'map', 'faction', 'story_arc', 'story_beat', 'timeline_event', 'rule_entry'];

export function isProposableEntityType(value: string): value is ProposableEntityType {
  return (PROPOSABLE_ENTITY_TYPES as string[]).includes(value);
}

export function toDomain(row: typeof proposals.$inferSelect): Proposal {
  return {
    id: row.id,
    campaignId: row.campaignId,
    entityType: row.entityType as Proposal['entityType'],
    entityId: row.entityId,
    action: row.action as ProposalAction,
    payload: fromJsonText<Record<string, unknown>>(row.payload, {}),
    snapshot: row.snapshot == null ? null : fromJsonText<Record<string, unknown> | null>(row.snapshot, null),
    baseUpdatedAt: row.baseUpdatedAt ?? null,
    baseSnapshotHash: row.baseSnapshotHash ?? null,
    proposer: row.proposer,
    proposerUserId: row.proposerUserId ?? '',
    proposerToken: row.proposerToken ?? null,
    // Validated on read (#501): a shape-drifted or hand-edited blob degrades to "no
    // provenance recorded" instead of emitting a malformed object in the API response.
    generationProvenance: AiGenerationProvenance.nullable()
      .catch(null)
      .parse(fromJsonText<unknown>(row.generationProvenance, null)),
    status: row.status as Proposal['status'],
    resolvedBy: row.resolvedBy,
    note: row.note,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Plain CRUD over the `proposals` table — no dependency on any domain module
 * (quests/npcs/locations/sessions/characters), so it can be imported by
 * those modules' controllers (for the write-path `?proposed=true` flow)
 * without creating a cycle with ProposalsModule (which depends on the
 * domain services to APPLY an approved proposal).
 */
@Injectable()
export class ProposalRecordsService {
  constructor(
    @Inject(DB) private readonly db: DrizzleDb,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  async create(
    campaignId: number,
    entityType: ProposableEntityType,
    entityId: number | null,
    action: ProposalAction,
    payload: Record<string, unknown>,
    user: RequestUser,
    role: Role,
    // Override the recorded proposer (issue #313). Co-DM authoring files proposals whose
    // author is the AI seat + model, NOT the DM who triggered the draft — so the review
    // queue attributes them to the AI, not a raw token/user name. Omitted ⇒ the write's
    // actual user (the normal member/PAT propose path).
    attribution?: {
      proposer: string;
      proposerUserId?: string;
      proposerToken?: string | null;
      generationProvenance?: AiGenerationProvenance | null;
    },
    // Long-running AI rewrites may need to pin the proposal to the exact authoritative
    // row that was sent to the model. Without this override, a human edit that lands
    // during generation would become the proposal's base even though the model never
    // saw it, allowing approval to overwrite that edit without a stale conflict (#1311).
    baseSnapshot?: Record<string, unknown>,
    opts?: {
      /** The version that its author read. If the target is newer, nothing is filed. */
      expectedUpdatedAt?: string;
      /** An AI sent single entries of a character sheet: the DM gets them together with the stored ones. */
      sheetEntries?: { remove?: readonly SheetEntry[] };
    },
  ): Promise<Proposal> {
    // AI provenance (issue #383): the driver seat carries its AI attribution on the principal
    // (`user.proposalAttribution`) rather than passing it explicitly at every mcp tool call site.
    // An explicit `attribution` argument (co-DM authoring) still wins; otherwise fall back to the
    // principal's default so a driver-forced proposal badges as an AI author, never the seat's
    // audit-actor id. Real users carry no proposalAttribution, so their path is unchanged.
    const attr = (attribution ?? user.proposalAttribution) as typeof attribution | undefined;

    // Capture the target's current state so the DM review UI can show a real
    // before/after diff (issue #3). Creates have no "before"; snapshot stays null.
    // Deletes snapshot too, so the DM can see exactly what would be removed.
    // Issue #817: authorize visibility (campaign-bound) BEFORE snapshotting — a
    // non-DM proposing against a hidden/unexplored id must get an indistinguishable
    // 404, never a proposal whose snapshot leaks prep. The persisted snapshot stays
    // the full DM-review copy; create/list responses project a redacted view for
    // non-DM callers (see projectProposal).
    const snapshot =
      action !== 'create' && entityId !== null
        ? baseSnapshot ?? await this.captureAuthorizedSnapshot(campaignId, entityType, entityId, role)
        : null;
    const baseUpdatedAt =
      snapshot !== null && typeof snapshot.updatedAt === 'string' ? snapshot.updatedAt : null;
    const baseSnapshotHash = snapshot !== null ? hashProposalSnapshot(snapshot) : null;
    if (opts?.expectedUpdatedAt && baseUpdatedAt !== null && opts.expectedUpdatedAt !== baseUpdatedAt) {
      throw staleWrite(opts.expectedUpdatedAt, baseUpdatedAt);
    }
    const asked = opts?.sheetEntries && snapshot !== null ? { ...payload, remove: opts.sheetEntries.remove } : null;
    if (asked) payload = keepUnnamedEntries(snapshot!, payload, asked.remove);
    payload = await this.keepUnseenLinks(campaignId, entityType, payload, snapshot, role);

    const ts = nowIso();
    const [row] = await this.db
      .insert(proposals)
      .values({
        campaignId,
        entityType,
        entityId,
        action,
        payload: toJsonText(payload),
        proposedPayload: asked && toJsonText(asked),
        snapshot: snapshot === null ? null : toJsonText(snapshot),
        baseUpdatedAt,
        baseSnapshotHash,
        // Attribution (issue #124): record the actual USER — display name for the
        // human-readable `proposer`, their stable id for the self-view filter — even
        // when the write arrives over a PAT (RequestUser resolves to the token's owning
        // user). The token name is kept as secondary provenance, never the identity.
        proposer: attr ? attr.proposer : user.name,
        proposerUserId: attr?.proposerUserId ?? user.id,
        proposerToken: attr ? (attr.proposerToken ?? null) : user.tokenContext ? user.tokenContext.name : null,
        generationProvenance: attr?.generationProvenance ? toJsonText(attr.generationProvenance) : null,
        status: 'pending',
        resolvedBy: '',
        note: '',
        createdAt: ts,
        updatedAt: ts,
      })
      .returning();

    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'proposal.create',
      entityType: row.entityType,
      entityId: row.id,
      campaignId,
      detail: `${action} ${entityType}${entityId ? ` #${entityId}` : ''}`,
    });

    // Tell the DM(s) a proposal is waiting (issue #263) — they own the review queue,
    // and previously a submission gave no signal at all. Fan out to every dm-role
    // member except the actor (a DM proposing to themselves needn't ping). No entity
    // deep-link: the target may not exist yet (create proposals) and the bell routes
    // proposal_* to the proposals queue. Best-effort — never fails the write.
    const roles = await this.notifications.memberRoles(campaignId);
    for (const [memberId, memberRole] of roles) {
      if (memberRole !== 'dm' || String(memberId) === user.id) continue;
      await this.notifications.notifyUser(memberId, campaignId, user, {
        type: 'proposal_submitted',
        title: `${user.name || 'A member'} proposed a ${action} to a ${entityType}`,
        actorName: user.name,
      });
    }

    // Egress projection (#817): non-DM proposers never see the raw DM-review snapshot
    // (or dmSecret in the echoed payload) on the create response.
    return this.projectOne(toDomain(row), role);
  }

  /**
   * These proposals, all of one campaign, as this caller may read them. Whoever proposed something
   * about a thing they see gets no number of a thing they do not: not in a link, and not as what an
   * approved proposal became while that is still hidden, nor what the DM changed in it. What the DM
   * wrote on somebody else's character sheet is not for them either, nor the entries of it that stay
   * beside the ones they sent. The hash is over the whole record, so it would let them check a guess.
   */
  private async project(list: Proposal[], role: Role): Promise<Proposal[]> {
    const out = projectProposals(list, role);
    if (role === 'dm' || out.length === 0) return out;
    const { campaignId } = out[0];
    const made = await anchorNamesFor(
      this.db,
      campaignId,
      // Rules are never hidden; story arcs, beats and generated maps are for the DM alone.
      out.filter((p) => (p.action === 'create' || p.status === 'approved') && !['rule_entry', 'story_arc', 'story_beat', 'map'].includes(p.entityType)),
      role,
    );
    const sheets = out.filter((p) => p.entityType === 'character' && p.entityId !== null).map((p) => p.entityId!);
    const owners = new Map(
      (sheets.length === 0 ? [] : await this.db.select({ id: characters.id, owner: characters.ownerUserId }).from(characters).where(inArray(characters.id, sheets)))
        .map((row) => [row.id, row.owner]),
    );
    const ownsSheet = (p: Proposal) => p.entityId !== null && owners.get(p.entityId) === p.proposerUserId;
    const unseen = out.filter(
      (p) =>
        (p.status === 'approved' && p.entityType !== 'rule_entry' && !made.has(`${p.entityType}:${p.entityId}`)) ||
        (p.entityType === 'character' && !ownsSheet(p)),
    );
    const proposed = unseen.length === 0 ? [] : await this.db
      .select({ id: proposals.id, payload: proposals.proposedPayload })
      .from(proposals)
      .where(and(inArray(proposals.id, unseen.map((p) => p.id)), isNotNull(proposals.proposedPayload)));
    const proposedById = new Map(proposed.map((row) => [row.id, fromJsonText<Record<string, unknown>>(row.payload!, {})]));
    for (const p of out) {
      const own = proposedById.get(p.id);
      if (own) p.payload = redactProposalRecord(own);
      p.baseSnapshotHash = null;
      if (p.action === 'create' && p.entityType !== 'rule_entry' && !made.has(`${p.entityType}:${p.entityId}`)) p.entityId = null;
      // Only the owner of a character reads its sheet; everybody knows its name.
      if (p.entityType === 'character' && p.snapshot && p.snapshot.ownerUserId !== p.proposerUserId) {
        p.snapshot = { name: p.snapshot.name };
      }
    }
    for (const type of ['quest', 'npc', 'location'] as const) {
      const about = out.filter((p) => p.entityType === type);
      const payloads = await withoutUnseenLinks(this.db, campaignId, about.map((p) => p.payload), LINKED_THINGS[type], role);
      const snapshots = await withoutUnseenLinks(this.db, campaignId, about.map((p) => p.snapshot ?? {}), LINKED_THINGS[type], role);
      about.forEach((p, i) => {
        p.payload = payloads[i];
        if (p.snapshot) p.snapshot = snapshots[i];
      });
    }
    return out;
  }

  private async projectOne(proposal: Proposal, role: Role): Promise<Proposal> {
    return (await this.project([proposal], role))[0];
  }

  /**
   * A proposer who was shown "no giver" because the giver is hidden sends that back with the rest of
   * the form. It is not a wish to remove the link: one they proposed themselves (`stored`) before it
   * was hidden stays, and one that the thing has is left out of what the DM approves. "No giver" is
   * left out too where there is none, or the answer would tell the two apart.
   */
  private async keepUnseenLinks(
    campaignId: number,
    entityType: string,
    payload: Record<string, unknown>,
    snapshot: Record<string, unknown> | null,
    role: Role,
    stored: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    if (role === 'dm' || !(entityType === 'quest' || entityType === 'npc' || entityType === 'location')) return payload;
    const links = LINKED_THINGS[entityType];
    const [shown, shownStored] = await withoutUnseenLinks(this.db, campaignId, [snapshot ?? {}, stored], links, role);
    const out = { ...payload };
    for (const key of Object.keys(links)) {
      if (out[key] !== null) continue;
      if (stored[key] != null && shownStored[key] === null) out[key] = stored[key];
      else if (shown[key] === null) delete out[key];
    }
    return out;
  }

  /**
   * Create a proposal and a caller-owned sidecar row in one DB transaction.
   * Audit and notifications intentionally remain post-commit, matching `create()`.
   */
  async createWithTransaction<T>(
    campaignId: number,
    entityType: ProposableEntityType,
    entityId: number | null,
    action: ProposalAction,
    payload: Record<string, unknown>,
    user: RequestUser,
    role: Role,
    work: (tx: ProposalTx, proposalRow: typeof proposals.$inferSelect) => T,
    attribution?: ProposalAttribution,
  ): Promise<{ proposal: Proposal; result: T }> {
    const attr = (attribution ?? user.proposalAttribution) as ProposalAttribution | undefined;

    const { row, result } = this.db.transaction((tx) => {
      const row = this.insertProposalRow(tx, campaignId, entityType, entityId, action, payload, user, role, attr);
      const result = work(tx, row);
      return { row, result };
    });

    await this.recordCreatedSideEffects(row, campaignId, entityType, entityId, action, user, role);
    return { proposal: await this.projectOne(toDomain(row), role), result };
  }

  private insertProposalRow(
    db: ProposalDb,
    campaignId: number,
    entityType: ProposableEntityType,
    entityId: number | null,
    action: ProposalAction,
    payload: Record<string, unknown>,
    user: RequestUser,
    role: Role,
    attr: ProposalAttribution | undefined,
  ): typeof proposals.$inferSelect {
    const snapshot =
      action !== 'create' && entityId !== null
        ? this.captureAuthorizedSnapshotInDb(db, campaignId, entityType, entityId, role)
        : null;
    const baseUpdatedAt =
      snapshot !== null && typeof snapshot.updatedAt === 'string' ? snapshot.updatedAt : null;
    const baseSnapshotHash = snapshot !== null ? hashProposalSnapshot(snapshot) : null;
    const ts = nowIso();

    return db
      .insert(proposals)
      .values({
        campaignId,
        entityType,
        entityId,
        action,
        payload: toJsonText(payload),
        snapshot: snapshot === null ? null : toJsonText(snapshot),
        baseUpdatedAt,
        baseSnapshotHash,
        proposer: attr ? attr.proposer : user.name,
        proposerUserId: attr?.proposerUserId ?? user.id,
        proposerToken: attr ? (attr.proposerToken ?? null) : user.tokenContext ? user.tokenContext.name : null,
        generationProvenance: attr?.generationProvenance ? toJsonText(attr.generationProvenance) : null,
        status: 'pending',
        resolvedBy: '',
        note: '',
        createdAt: ts,
        updatedAt: ts,
      })
      .returning()
      .get();
  }

  private async recordCreatedSideEffects(
    row: typeof proposals.$inferSelect,
    campaignId: number,
    entityType: ProposableEntityType,
    entityId: number | null,
    action: ProposalAction,
    user: RequestUser,
    role: Role,
  ): Promise<void> {
    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'proposal.create',
      entityType: row.entityType,
      entityId: row.id,
      campaignId,
      detail: `${action} ${entityType}${entityId ? ` #${entityId}` : ''}`,
    });

    const roles = await this.notifications.memberRoles(campaignId);
    for (const [memberId, memberRole] of roles) {
      if (memberRole !== 'dm' || String(memberId) === user.id) continue;
      await this.notifications.notifyUser(memberId, campaignId, user, {
        type: 'proposal_submitted',
        title: `${user.name || 'A member'} proposed a ${action} to a ${entityType}`,
        actorName: user.name,
      });
    }
  }

  /**
   * Load the target's current authorized snapshot for approve-time stale checks
   * (issue #681). Returns null when the entity no longer exists (deleted).
   */
  async getCurrentAuthorizedSnapshot(
    campaignId: number,
    entityType: ProposableEntityType,
    entityId: number,
    role: Role,
  ): Promise<Record<string, unknown> | null> {
    try {
      return await this.captureAuthorizedSnapshot(campaignId, entityType, entityId, role);
    } catch (err) {
      if (err instanceof NotFoundException) return null;
      throw err;
    }
  }

  /**
   * Load the target in the already-authorized campaign, enforce the same visibility
   * rules as the entity GET endpoints (hidden / unexplored → indistinguishable 404),
   * and return the FULL unredacted domain snapshot for DM review persistence.
   */
  private async captureAuthorizedSnapshot(
    campaignId: number,
    entityType: ProposableEntityType,
    entityId: number,
    role: Role,
  ): Promise<Record<string, unknown> | null> {
    switch (entityType) {
      case 'quest': {
        const [row] = await this.db
          .select()
          .from(quests)
          .where(and(eq(quests.id, entityId), eq(quests.campaignId, campaignId), notDeleted(quests.deletedAt)))
          .limit(1);
        if (!row) throw new NotFoundException(`Quest ${entityId} not found`);
        const domain = questToDomain(row);
        if (!isVisibleTo(domain, role)) throw new NotFoundException(`Quest ${entityId} not found`);
        return { ...domain };
      }
      case 'npc': {
        const [row] = await this.db
          .select()
          .from(npcs)
          .where(and(eq(npcs.id, entityId), eq(npcs.campaignId, campaignId), notDeleted(npcs.deletedAt)))
          .limit(1);
        if (!row) throw new NotFoundException(`NPC ${entityId} not found`);
        const domain = npcToDomain(row);
        if (!isVisibleTo(domain, role)) throw new NotFoundException(`NPC ${entityId} not found`);
        return { ...domain };
      }
      case 'location': {
        const [row] = await this.db
          .select()
          .from(locations)
          .where(and(eq(locations.id, entityId), eq(locations.campaignId, campaignId), notDeleted(locations.deletedAt)))
          .limit(1);
        if (!row) throw new NotFoundException(`Location ${entityId} not found`);
        // Unexplored locations are hidden prep for non-DM (same rule as LocationsService).
        if (role !== 'dm' && row.status === 'unexplored') {
          throw new NotFoundException(`Location ${entityId} not found`);
        }
        return { ...locationToDomain(row) };
      }
      case 'session': {
        const [row] = await this.db
          .select()
          .from(sessions)
          .where(and(eq(sessions.id, entityId), eq(sessions.campaignId, campaignId), notDeleted(sessions.deletedAt)))
          .limit(1);
        if (!row) throw new NotFoundException(`Session ${entityId} not found`);
        // Sessions are member-visible; dmSecret is stripped only at proposer projection.
        return { ...sessionToDomain(row) };
      }
      case 'character': {
        const [row] = await this.db
          .select()
          .from(characters)
          .where(and(eq(characters.id, entityId), eq(characters.campaignId, campaignId), notDeleted(characters.deletedAt)))
          .limit(1);
        if (!row) throw new NotFoundException(`Character ${entityId} not found`);
        // Characters are member-visible; dmSecret is stripped only at proposer projection.
        return { ...characterToDomain(row) };
      }
      // Co-DM (issue #313) files encounter/map proposals as CREATEs only (the payload is
      // seeded generator params, applied by re-running the generator on approve), so this
      // update/delete-only snapshot path is never reached for them — there is no prior row
      // to diff against a fresh generation. Return null explicitly to keep the switch total.
      case 'encounter':
      case 'map':
        return null;
      case 'faction': {
        // Co-DM faction drafts (#1056) are create-only today, but update proposals
        // still need a prior-row snapshot when filed (and for non-AI proposers).
        const [row] = await this.db
          .select()
          .from(factions)
          .where(and(eq(factions.id, entityId), eq(factions.campaignId, campaignId)))
          .limit(1);
        if (!row) throw new NotFoundException(`Faction ${entityId} not found`);
        // Factions with hidden=true are DM-only prep — non-DMs must not see them.
        if (role !== 'dm' && row.hidden) throw new NotFoundException(`Faction ${entityId} not found`);
        return { ...row };
      }
      case 'story_arc': {
        const [row] = await this.db
          .select()
          .from(storyArcs)
          .where(and(eq(storyArcs.id, entityId), eq(storyArcs.campaignId, campaignId), notDeleted(storyArcs.deletedAt)))
          .limit(1);
        if (!row) throw new NotFoundException(`Story arc ${entityId} not found`);
        return {
          id: row.id,
          campaignId: row.campaignId,
          title: row.title,
          summary: row.summary,
          status: row.status,
          sortOrder: row.sortOrder,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
      }
      case 'story_beat': {
        const [row] = await this.db
          .select()
          .from(storyBeats)
          .where(and(eq(storyBeats.id, entityId), eq(storyBeats.campaignId, campaignId)))
          .limit(1);
        if (!row) throw new NotFoundException(`Story beat ${entityId} not found`);
        return {
          id: row.id,
          campaignId: row.campaignId,
          arcId: row.arcId,
          title: row.title,
          body: row.body,
          status: row.status,
          sortOrder: row.sortOrder,
          sessionId: row.sessionId,
          questId: row.questId,
          encounterId: row.encounterId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
      }
      case 'rule_entry': {
        const [row] = await this.db.select().from(ruleEntries).where(and(eq(ruleEntries.id, entityId), eq(ruleEntries.campaignId, campaignId))).limit(1);
        if (!row) throw new NotFoundException(`Homebrew rule entry ${entityId} not found`);
        return { id: row.id, slug: row.slug, name: row.name, type: row.type, summary: row.summary, body: row.body, dataJson: row.dataJson, rightsStatus: row.rightsStatus, license: row.license, attribution: row.attribution, author: row.author, sourceUrl: row.sourceUrl, iconSlug: row.iconSlug, updatedAt: row.updatedAt, archivedAt: row.archivedAt };
      }
      case 'timeline_event': {
        const [row] = await this.db
          .select()
          .from(timelineEvents)
          .where(and(eq(timelineEvents.id, entityId), eq(timelineEvents.campaignId, campaignId), notDeleted(timelineEvents.deletedAt)))
          .limit(1);
        if (!row) throw new NotFoundException(`Timeline event ${entityId} not found`);
        const domain = timelineEventToDomain(row);
        if (!isVisibleTo(domain, role)) throw new NotFoundException(`Timeline event ${entityId} not found`);
        return { ...domain };
      }
    }
  }

  private captureAuthorizedSnapshotInDb(
    db: ProposalDb,
    campaignId: number,
    entityType: ProposableEntityType,
    entityId: number,
    role: Role,
  ): Record<string, unknown> | null {
    switch (entityType) {
      case 'quest': {
        const row = db
          .select()
          .from(quests)
          .where(and(eq(quests.id, entityId), eq(quests.campaignId, campaignId), notDeleted(quests.deletedAt)))
          .limit(1)
          .get();
        if (!row) throw new NotFoundException(`Quest ${entityId} not found`);
        const domain = questToDomain(row);
        if (!isVisibleTo(domain, role)) throw new NotFoundException(`Quest ${entityId} not found`);
        return { ...domain };
      }
      case 'npc': {
        const row = db
          .select()
          .from(npcs)
          .where(and(eq(npcs.id, entityId), eq(npcs.campaignId, campaignId), notDeleted(npcs.deletedAt)))
          .limit(1)
          .get();
        if (!row) throw new NotFoundException(`NPC ${entityId} not found`);
        const domain = npcToDomain(row);
        if (!isVisibleTo(domain, role)) throw new NotFoundException(`NPC ${entityId} not found`);
        return { ...domain };
      }
      case 'location': {
        const row = db
          .select()
          .from(locations)
          .where(and(eq(locations.id, entityId), eq(locations.campaignId, campaignId), notDeleted(locations.deletedAt)))
          .limit(1)
          .get();
        if (!row) throw new NotFoundException(`Location ${entityId} not found`);
        if (role !== 'dm' && row.status === 'unexplored') {
          throw new NotFoundException(`Location ${entityId} not found`);
        }
        return { ...locationToDomain(row) };
      }
      case 'session': {
        const row = db
          .select()
          .from(sessions)
          .where(and(eq(sessions.id, entityId), eq(sessions.campaignId, campaignId), notDeleted(sessions.deletedAt)))
          .limit(1)
          .get();
        if (!row) throw new NotFoundException(`Session ${entityId} not found`);
        return { ...sessionToDomain(row) };
      }
      case 'character': {
        const row = db
          .select()
          .from(characters)
          .where(and(eq(characters.id, entityId), eq(characters.campaignId, campaignId), notDeleted(characters.deletedAt)))
          .limit(1)
          .get();
        if (!row) throw new NotFoundException(`Character ${entityId} not found`);
        return { ...characterToDomain(row) };
      }
      case 'encounter':
      case 'map':
        return null;
      case 'faction': {
        const row = db
          .select()
          .from(factions)
          .where(and(eq(factions.id, entityId), eq(factions.campaignId, campaignId)))
          .limit(1)
          .get();
        if (!row) throw new NotFoundException(`Faction ${entityId} not found`);
        if (role !== 'dm' && row.hidden) throw new NotFoundException(`Faction ${entityId} not found`);
        return { ...row };
      }
      case 'story_arc': {
        const row = db
          .select()
          .from(storyArcs)
          .where(and(eq(storyArcs.id, entityId), eq(storyArcs.campaignId, campaignId), notDeleted(storyArcs.deletedAt)))
          .limit(1)
          .get();
        if (!row) throw new NotFoundException(`Story arc ${entityId} not found`);
        return {
          id: row.id,
          campaignId: row.campaignId,
          title: row.title,
          summary: row.summary,
          status: row.status,
          sortOrder: row.sortOrder,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
      }
      case 'story_beat': {
        const row = db
          .select()
          .from(storyBeats)
          .where(and(eq(storyBeats.id, entityId), eq(storyBeats.campaignId, campaignId)))
          .limit(1)
          .get();
        if (!row) throw new NotFoundException(`Story beat ${entityId} not found`);
        return {
          id: row.id,
          campaignId: row.campaignId,
          arcId: row.arcId,
          title: row.title,
          body: row.body,
          status: row.status,
          sortOrder: row.sortOrder,
          sessionId: row.sessionId,
          questId: row.questId,
          encounterId: row.encounterId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
      }
      case 'rule_entry': {
        const row = db
          .select()
          .from(ruleEntries)
          .where(and(eq(ruleEntries.id, entityId), eq(ruleEntries.campaignId, campaignId)))
          .limit(1)
          .get();
        if (!row) throw new NotFoundException(`Homebrew rule entry ${entityId} not found`);
        return {
          id: row.id,
          slug: row.slug,
          name: row.name,
          type: row.type,
          summary: row.summary,
          body: row.body,
          dataJson: row.dataJson,
          rightsStatus: row.rightsStatus,
          license: row.license,
          attribution: row.attribution,
          author: row.author,
          sourceUrl: row.sourceUrl,
          iconSlug: row.iconSlug,
          updatedAt: row.updatedAt,
          archivedAt: row.archivedAt,
        };
      }
      case 'timeline_event': {
        const row = db
          .select()
          .from(timelineEvents)
          .where(and(eq(timelineEvents.id, entityId), eq(timelineEvents.campaignId, campaignId), notDeleted(timelineEvents.deletedAt)))
          .limit(1)
          .get();
        if (!row) throw new NotFoundException(`Timeline event ${entityId} not found`);
        const domain = timelineEventToDomain(row);
        if (!isVisibleTo(domain, role)) throw new NotFoundException(`Timeline event ${entityId} not found`);
        return { ...domain };
      }
    }
  }

  /**
   * List a campaign's proposals, newest first. `opts.proposerUserId` scopes the
   * result to a single submitter — the proposer self-view (issue #124): a non-DM
   * member sees only what they authored, while the DM (no filter) sees everyone's.
   * `opts.aiProposer` is for the AI that runs the game, which reads as a player does. It shares its
   * id with the AI that drafts for the DM, so its name counts too. Proposals that themselves say
   * "hidden" or "unexplored" are left out. One that says nothing about it is listed, also when the
   * thing is hidden once approved: these are the AI's own words, and it is told the DM's answer anyway.
   * `role` drives snapshot/payload projection (#817).
   */
  async listForCampaign(
    campaignId: number,
    status: string | undefined,
    role: Role,
    opts?: { proposerUserId?: string; aiProposer?: string },
  ): Promise<Proposal[]> {
    const rows = await this.db
      .select()
      .from(proposals)
      .where(eq(proposals.campaignId, campaignId))
      .orderBy(desc(proposals.id));
    let all = rows.map(toDomain);
    if (opts?.proposerUserId !== undefined) {
      all = all.filter((p) => p.proposerUserId === opts.proposerUserId);
    }
    if (opts?.aiProposer !== undefined) {
      all = all.filter(
        (p) =>
          p.proposer === opts.aiProposer &&
          ![p.payload, p.snapshot].some((record) => record && isSnapshotHiddenFromNonDm(record, p.entityType)),
      );
    }
    const filtered = status ? all.filter((p) => p.status === status) : all;
    return this.project(filtered, role);
  }

  /** Say which of these a DM answers together with a turn of the AI that runs the game (#2484). */
  withAiTurns(campaignId: number, list: Proposal[]): Proposal[] {
    const waiting = list.filter((p) => p.status === 'pending').map((p) => p.id);
    if (waiting.length === 0) return list;
    const turns = turnsOfProposals(this.db, campaignId, waiting);
    return list.map((p) => (turns.has(p.id) ? { ...p, aiTurnId: turns.get(p.id) } : p));
  }

  /** Say what of a character sheet these ask to take off that is not on it: the payload shows nothing of that. For DMs only. */
  async withRemoveNotFound(list: Proposal[]): Promise<Proposal[]> {
    const ids = list.filter((p) => p.entityType === 'character' && p.action === 'update').map((p) => p.id);
    if (ids.length === 0) return list;
    const rows = await this.db
      .select({ id: proposals.id, payload: proposals.proposedPayload })
      .from(proposals)
      .where(and(inArray(proposals.id, ids), isNotNull(proposals.proposedPayload)));
    const asked = new Map(rows.map((row) => [row.id, fromJsonText<{ remove?: SheetEntry[] }>(row.payload!, {}).remove]));
    return list.map((p) => {
      const removeNotFound = notOnSheet(p.snapshot ?? {}, asked.get(p.id));
      return removeNotFound.length > 0 ? { ...p, removeNotFound } : p;
    });
  }

  async latestForCampaign(campaignId: number, limit = 500, role: Role = 'dm'): Promise<Proposal[]> {
    const rows = await this.db
      .select()
      .from(proposals)
      .where(eq(proposals.campaignId, campaignId))
      .orderBy(desc(proposals.id))
      .limit(limit);
    return this.project(rows.map(toDomain), role);
  }

  async getRowOrThrow(id: number) {
    const [row] = await this.db.select().from(proposals).where(eq(proposals.id, id)).limit(1);
    if (!row) throw new NotFoundException(`Proposal ${id} not found`);
    return row;
  }

  /**
   * After a successful entity write, atomically backfill bookkeeping and record
   * the proposal.approve audit row (issue #681). Guarded on `status = 'approved'`
   * so a reverted claim is never finalized.
   */
  finalizeApproved(
    id: number,
    user: RequestUser,
    role: Role,
    opts?: { payload?: Record<string, unknown>; entityId?: number },
  ): void {
    const ts = nowIso();
    const actor = auditActor(user);
    this.db.transaction((tx) => {
      const row = tx.select().from(proposals).where(eq(proposals.id, id)).limit(1).get();
      if (!row || row.status !== 'approved') return;

      if (opts?.entityId !== undefined && row.entityId == null) {
        tx.update(proposals)
          .set({ entityId: opts.entityId, updatedAt: ts })
          .where(and(eq(proposals.id, id), eq(proposals.status, 'approved'), isNull(proposals.entityId)))
          .run();
      }
      if (opts?.payload !== undefined) {
        tx.update(proposals)
          .set({ payload: toJsonText(opts.payload), proposedPayload: row.proposedPayload ?? row.payload, updatedAt: ts })
          .where(and(eq(proposals.id, id), eq(proposals.status, 'approved')))
          .run();
      }

      tx.insert(auditLog)
        .values({
          campaignId: row.campaignId,
          actor,
          actorRole: role,
          action: 'proposal.approve',
          entityType: row.entityType,
          entityId: id,
          detail: '',
          createdAt: ts,
        })
        .run();
    });
  }

  /**
   * Persist an amended payload for a still-pending proposal (edit-before-approve):
   * the DM tweaked the proposed create/update body at approval time, so the stored
   * record matches what actually gets applied. Guarded on `status = 'pending'` so a
   * concurrently-resolved proposal isn't rewritten.
   */
  async updatePayload(id: number, payload: Record<string, unknown>): Promise<void> {
    await this.db
      .update(proposals)
      .set({ payload: toJsonText(payload), updatedAt: nowIso() })
      .where(and(eq(proposals.id, id), eq(proposals.status, 'pending')));
  }

  /**
   * Revise a still-pending proposal's payload (issue #124): the proposer amends
   * their own proposed create/update body before the DM acts. Guarded on
   * `status = 'pending'` so an already-resolved (or withdrawn) proposal isn't
   * rewritten. Returns the updated domain row, or null if it was no longer
   * pending (lost a race to a resolver). Ownership is checked by the caller.
   * `role` projects the returned proposal for non-DM proposers (#817).
   * `singleEntries`: over MCP, a part of a character sheet keeps its other entries. The same goes for
   * whoever filed one that way and was not shown the others. What it takes off stays taken off, and
   * `sent` is `payload` as it came, without what the schema puts in where nothing was said. Whoever
   * sees the whole of one that was filed that way says with it what is taken off from now on.
   */
  async revisePayload(
    id: number,
    payload: Record<string, unknown>,
    role: Role,
    singleEntries = false,
    sent: Record<string, unknown> = payload,
  ): Promise<Proposal | null> {
    const row0 = await this.getRowOrThrow(id);
    const { campaignId, entityType, action, snapshot, payload: stored } = toDomain(row0);
    const sawWhole = role === 'dm' || snapshot?.ownerUserId === row0.proposerUserId;
    let proposed: Record<string, unknown> | null = null;
    if (entityType === 'character' && action === 'update' && snapshot && (singleEntries || (row0.proposedPayload !== null && !sawWhole))) {
      const { remove } = fromJsonText<{ remove?: SheetEntry[] }>(row0.proposedPayload, {});
      const entries = CharacterEntriesUpdate.parse(sent);
      proposed = { ...entries, remove };
      payload = keepUnnamedEntries(snapshot, entries, remove);
    } else if (row0.proposedPayload !== null && snapshot) {
      proposed = { ...payload, remove: entriesLeftOut(snapshot, payload) };
    }
    payload = await this.keepUnseenLinks(campaignId, entityType, payload, snapshot, role, stored);
    const [row] = await this.db
      .update(proposals)
      .set({ payload: toJsonText(payload), proposedPayload: proposed && toJsonText(proposed), updatedAt: nowIso() })
      .where(and(eq(proposals.id, id), eq(proposals.status, 'pending')))
      .returning();
    return row ? this.projectOne(toDomain(row), role) : null;
  }

  /**
   * Take a newer state of the target as the one that a pending proposal is about (#2484). What it
   * proposes stays the same, so `updatedAt` does too: it is the version that the DM read.
   */
  async rebase(id: number, snapshot: Record<string, unknown>): Promise<void> {
    await this.db
      .update(proposals)
      .set({
        snapshot: toJsonText(snapshot),
        baseUpdatedAt: typeof snapshot.updatedAt === 'string' ? snapshot.updatedAt : null,
        baseSnapshotHash: hashProposalSnapshot(snapshot),
      })
      .where(and(eq(proposals.id, id), eq(proposals.status, 'pending')));
  }

  /**
   * Backfill the created entity's id onto an approved create-proposal (issue #124):
   * once the create applies, the proposal record points at the row it produced, so
   * canon provenance survives acceptance. Guarded on `entity_id IS NULL` so it never
   * clobbers an already-set target, and applied right after the successful write.
   */
  async backfillEntityId(id: number, entityId: number): Promise<void> {
    await this.db
      .update(proposals)
      .set({ entityId, updatedAt: nowIso() })
      .where(and(eq(proposals.id, id), isNull(proposals.entityId)));
  }

  /**
   * Withdraw a still-pending proposal (issue #124): a compare-and-set to the
   * `withdrawn` terminal state, guarded on BOTH `status = 'pending'` and the
   * proposer's own user id, so a member can only ever pull their own proposal and
   * only while it is still pending (a concurrent DM approve/reject wins the CAS).
   * Returns the withdrawn domain row, or null if the guard didn't match.
   * `role` projects the returned proposal for non-DM proposers (#817).
   */
  async markWithdrawn(id: number, proposerUserId: string, role: Role): Promise<Proposal | null> {
    const [row] = await this.db
      .update(proposals)
      .set({ status: 'withdrawn', updatedAt: nowIso() })
      .where(
        and(
          eq(proposals.id, id),
          eq(proposals.status, 'pending'),
          eq(proposals.proposerUserId, proposerUserId),
        ),
      )
      .returning();
    return row ? this.projectOne(toDomain(row), role) : null;
  }

  /**
   * Atomically transition a proposal from `pending` to `approved`/`rejected`.
   * This is a compare-and-set: the `AND status='pending'` guard means SQLite
   * only touches the row if it is still pending, and `.returning()` reports
   * whether that row actually changed. Two concurrent approve/reject calls (DM
   * double-click, or web + MCP agent) therefore can't both win — exactly one
   * gets the row back; the other gets `null` and the caller raises 409. This
   * is the linchpin of the fix for issue #85: the status flip is the single
   * point of serialization, so the entity write downstream applies at most once.
   *
   * Returns the resolved domain row, or `null` if the proposal was not pending
   * (already resolved, or lost the race to a concurrent resolver).
   * `readAt` also asks that the proposal was not revised since the caller read it.
   * DM-only callers — full (unprojected) snapshot is returned.
   */
  async markResolved(
    id: number,
    status: 'approved' | 'rejected',
    note: string,
    user: RequestUser,
    readAt?: string,
  ): Promise<Proposal | null> {
    const [row] = await this.db
      .update(proposals)
      .set({ status, resolvedBy: auditActor(user), note, updatedAt: nowIso() })
      .where(and(eq(proposals.id, id), eq(proposals.status, 'pending'), readAt ? eq(proposals.updatedAt, readAt) : undefined))
      .returning();
    return row ? toDomain(row) : null;
  }

  /**
   * Roll a claimed proposal back to `pending` (see ProposalsService.approve):
   * approve claims the row first, then applies the entity write. If that write
   * throws, this undoes the claim so the proposal is re-approvable rather than
   * stranded as `approved` with no write applied. Guarded on `status='approved'`
   * so it only ever reverts a claim this request made, never someone else's
   * resolution.
   */
  async revertToPending(id: number): Promise<void> {
    await this.db
      .update(proposals)
      .set({ status: 'pending', resolvedBy: '', note: '', updatedAt: nowIso() })
      .where(and(eq(proposals.id, id), eq(proposals.status, 'approved')))
      .returning();
  }
}
