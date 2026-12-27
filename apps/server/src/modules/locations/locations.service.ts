import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, ne, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { LocationCreate, LocationUpdate } from '@campfire/schema';
import type { Location, Role } from '@campfire/schema';
import { DB, type DrizzleDb } from '../../db/db.module';
import { locations, campaigns } from '../../db/schema';
import { nowIso } from '../../common/time';
import { notDeleted } from '../../common/soft-delete';
import { redactSecret, redactSecrets } from '../../common/redact';
import { LINKED_THINGS, withoutUnseenLinks } from '../../common/anchor-visibility';
import { AuditService } from '../audit/audit.service';
import { RevisionsService } from '../revisions/revisions.service';
import { auditActor } from '../../common/user.types';
import type { RequestUser } from '../../common/user.types';

type LocationCreateInput = z.infer<typeof LocationCreate>;
type LocationUpdateInput = z.infer<typeof LocationUpdate>;
type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

export function toDomain(row: typeof locations.$inferSelect): Location {
  return {
    id: row.id,
    campaignId: row.campaignId,
    parentId: row.parentId,
    name: row.name,
    kind: row.kind,
    status: row.status as Location['status'],
    mapX: row.mapX,
    mapY: row.mapY,
    body: row.body,
    dmSecret: row.dmSecret,
    portraitUrl: row.portraitUrl,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

@Injectable()
export class LocationsService {
  constructor(
    @Inject(DB) private readonly db: DrizzleDb,
    private readonly audit: AuditService,
    private readonly revisions: RevisionsService,
  ) {}

  /**
   * Entity-level secrecy (issue #42) for locations reconciles with the existing
   * `status` enum rather than adding a separate `hidden` flag: an `unexplored`
   * location is the DM's un-revealed prep and must not appear in any non-DM read.
   * The DM reveals it via the discovery action (status → explored|current).
   */
  private isHiddenFrom(status: string, role: Role): boolean {
    return role !== 'dm' && status === 'unexplored';
  }

  /**
   * Validate a location's parentId (self-referencing locations.id) for nesting (#99):
   * it must reference an existing location in the SAME campaign, a location cannot be
   * its own parent, and reparenting must not create a cycle. Mirrors the quest parent
   * guard (#95). `excludeLocationId` (update only) rejects self-parenting and cycles;
   * create has no id yet so it can never close a loop.
   */
  private async validateParentRef(
    parentId: number | null | undefined,
    campaignId: number,
    excludeLocationId?: number,
  ): Promise<void> {
    if (parentId == null) return;
    if (excludeLocationId != null && parentId === excludeLocationId) {
      throw new BadRequestException('A location cannot be its own parent');
    }
    const [row] = await this.db
      .select({ id: locations.id })
      .from(locations)
      .where(and(eq(locations.id, parentId), eq(locations.campaignId, campaignId), notDeleted(locations.deletedAt)))
      .limit(1);
    if (!row) throw new BadRequestException(`parentId ${parentId} does not exist in this campaign`);
    if (excludeLocationId != null) {
      await this.assertNoAncestorCycle(parentId, excludeLocationId, campaignId);
    }
  }

  /**
   * Walk the parent chain starting at `startParentId`. Throws 400 if it reaches
   * `locationId` (the location being reparented) — that would create a cycle where
   * a location becomes its own ancestor. A local `seen` set guards against looping
   * forever on pre-existing cyclic legacy rows that don't involve `locationId`.
   */
  private async assertNoAncestorCycle(startParentId: number, locationId: number, campaignId: number): Promise<void> {
    let cursor: number | null = startParentId;
    const seen = new Set<number>();
    while (cursor != null) {
      if (cursor === locationId) {
        throw new BadRequestException('parentId would create a cycle: a location cannot be its own ancestor');
      }
      if (seen.has(cursor)) break;
      seen.add(cursor);
      const [row]: { parentId: number | null }[] = await this.db
        .select({ parentId: locations.parentId })
        .from(locations)
        .where(and(eq(locations.id, cursor), eq(locations.campaignId, campaignId), notDeleted(locations.deletedAt)))
        .limit(1);
      cursor = row?.parentId ?? null;
    }
  }

  async listForCampaign(campaignId: number, role: Role): Promise<Location[]> {
    const rows = await this.db.select().from(locations).where(and(eq(locations.campaignId, campaignId), notDeleted(locations.deletedAt)));
    const visible = rows.filter((r) => !this.isHiddenFrom(r.status, role));
    return withoutUnseenLinks(this.db, campaignId, redactSecrets(visible.map(toDomain), role), LINKED_THINGS.location, role);
  }

  async getRowOrThrow(id: number, includeDeleted = false) {
    const [row] = await this.db.select().from(locations).where(eq(locations.id, id)).limit(1);
    // A trashed location (soft-deleted, #116) reads as nonexistent unless includeDeleted (restore).
    if (!row || (!includeDeleted && row.deletedAt != null)) throw new NotFoundException(`Location ${id} not found`);
    return row;
  }

  /**
   * #159: case-insensitive name lookup within one campaign — the basis for real
   * upsert semantics. `upsert_location` with no id looks here first; a hit updates
   * the existing location instead of creating a duplicate, so a scribe's identical
   * re-run (timeout-after-commit, or a re-issued prompt) is idempotent. Scoped to
   * the campaign, so same-named locations in different campaigns never collide.
   * Returns the oldest match (lowest id) if legacy duplicates already exist.
   */
  async findRowByName(campaignId: number, name: string, role: Role) {
    const [row] = await this.db
      .select()
      .from(locations)
      .where(and(
        eq(locations.campaignId, campaignId),
        sql`lower(${locations.name}) = lower(${name})`,
        notDeleted(locations.deletedAt),
        // A name match on something the caller may not see would tell them that it exists.
        role === 'dm' ? undefined : ne(locations.status, 'unexplored'),
      ))
      .orderBy(locations.id)
      .limit(1);
    return row;
  }

  async getOrThrow(id: number, role: Role): Promise<Location> {
    const row = await this.getRowOrThrow(id);
    // Unexplored location → 404 for non-DM, so its existence isn't leaked (issue #42).
    if (this.isHiddenFrom(row.status, role)) throw new NotFoundException(`Location ${id} not found`);
    const [readable] = await withoutUnseenLinks(this.db, row.campaignId, [redactSecret(toDomain(row), role)], LINKED_THINGS.location, role);
    return readable;
  }

  async create(campaignId: number, input: LocationCreateInput, user: RequestUser, role: Role): Promise<Location> {
    await this.validateParentRef(input.parentId, campaignId);
    const ts = nowIso();
    const row = this.db.transaction((tx) => {
      const [added] = tx.insert(locations).values({
        campaignId,
        parentId: input.parentId ?? null,
        name: input.name,
        kind: input.kind ?? '',
        status: input.status ?? 'unexplored',
        mapX: input.mapX ?? null,
        mapY: input.mapY ?? null,
        body: input.body ?? '',
        dmSecret: input.dmSecret ?? '',
        portraitUrl: input.portraitUrl ?? null,
        createdAt: ts,
        updatedAt: ts,
      }).returning().all();
      if (added.status === 'current') this.moveParty(tx, added, ts);
      return added;
    });
    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'location.create',
      entityType: 'location',
      entityId: row.id,
      campaignId,
    });
    // Initial prose tip so the first overwrite keeps real authorship (#813).
    if (row.body !== '') {
      await this.revisions.commitProseVersion({
        entityType: 'location',
        entityId: row.id,
        campaignId,
        priorProse: '',
        nextProse: row.body,
        user,
      });
    }
    return redactSecret(toDomain(row), role);
  }

  async update(
    id: number,
    input: LocationUpdateInput,
    user: RequestUser,
    role: Role,
    opts?: { expectedUpdatedAt?: string },
  ): Promise<Location> {
    const existing = await this.getRowOrThrow(id);
    // Optimistic concurrency (#157): 409 on a stale expectedUpdatedAt before any write.
    this.revisions.assertNotStale(existing, opts?.expectedUpdatedAt);
    await this.validateParentRef(input.parentId, existing.campaignId, id);
    // Commit an immutable prose version when the body changes (#157/#813).
    if (input.body !== undefined && input.body !== existing.body) {
      await this.revisions.commitProseVersion({
        entityType: 'location',
        entityId: id,
        campaignId: existing.campaignId,
        priorProse: existing.body,
        nextProse: input.body,
        user,
      });
    }
    const ts = nowIso();
    const row = this.db.transaction((tx) => {
      const [changed] = tx.update(locations).set({ ...input, updatedAt: ts }).where(eq(locations.id, id)).returning().all();
      if (input.status === 'current') this.moveParty(tx, changed, ts);
      return changed;
    });
    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'location.update',
      entityType: 'location',
      entityId: id,
      campaignId: existing.campaignId,
      // #161: record the changed fields so the audit log is a real delta channel
      // (empty detail before). Matches the characters/encounters/members convention.
      detail: JSON.stringify(input),
    });
    return redactSecret(toDomain(row), role);
  }

  /**
   * Soft-delete (trash) a location (issue #116) — reversible. Only stamps `deleted_at`;
   * the location vanishes from normal reads (and from map/list queries) but every row
   * survives for restore(). Unlike the old hard delete we deliberately DON'T null the
   * NPCs pinned here, the campaign's currentLocationId, or re-parent child locations —
   * all of those are irreversible mutations. Those inbound references simply resolve to
   * a now-hidden location in the meantime, and light back up on restore.
   */
  async remove(id: number, user: RequestUser, role: Role): Promise<void> {
    const existing = await this.getRowOrThrow(id);
    await this.db.update(locations).set({ deletedAt: nowIso(), updatedAt: nowIso() }).where(eq(locations.id, id));
    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'location.delete',
      entityType: 'location',
      entityId: id,
      campaignId: existing.campaignId,
      detail: 'soft-delete (trashed)',
    });
  }

  /** Restore a trashed location (issue #116) — clears `deleted_at`. 404 if it isn't trashed. */
  async restore(id: number, user: RequestUser, role: Role): Promise<Location> {
    const existing = await this.getRowOrThrow(id, true);
    if (existing.deletedAt == null) throw new NotFoundException(`Location ${id} is not in the trash`);
    const [row] = await this.db
      .update(locations)
      .set({ deletedAt: null, updatedAt: nowIso() })
      .where(eq(locations.id, id))
      .returning();
    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'location.restore',
      entityType: 'location',
      entityId: id,
      campaignId: existing.campaignId,
    });
    return redactSecret(toDomain(row), role);
  }

  /** The party is at this place now: no other place stays 'current', and the campaign points here. */
  private moveParty(tx: Tx, to: { id: number; campaignId: number }, ts: string): void {
    tx.update(locations)
      .set({ status: 'explored', updatedAt: ts })
      .where(
        and(
          eq(locations.campaignId, to.campaignId),
          eq(locations.status, 'current'),
          ne(locations.id, to.id),
          notDeleted(locations.deletedAt),
        ),
      )
      .run();
    tx.update(campaigns).set({ currentLocationId: to.id, updatedAt: ts }).where(eq(campaigns.id, to.campaignId)).run();
  }

  /**
   * Set a location's status. When set to 'current', demote any previous
   * 'current' location in the same campaign to 'explored' and set
   * campaign.currentLocationId to this location.
   */
  async discover(id: number, status: Location['status'], user: RequestUser, role: Role): Promise<Location> {
    const ts = nowIso();
    let row!: typeof locations.$inferSelect;

    // better-sqlite3 serializes this synchronous callback, so two racing
    // promotions cannot interleave their demotion, promotion, and pointer
    // writes. A failure in any statement rolls the whole state change back.
    this.db.transaction((tx) => {
      const [existing] = tx
        .select()
        .from(locations)
        .where(and(eq(locations.id, id), notDeleted(locations.deletedAt)))
        .limit(1)
        .all();
      if (!existing) throw new NotFoundException(`Location ${id} not found`);

      [row] = tx
        .update(locations)
        .set({ status, updatedAt: ts })
        .where(and(eq(locations.id, id), notDeleted(locations.deletedAt)))
        .returning()
        .all();

      if (status === 'current') this.moveParty(tx, existing, ts);
    });

    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'location.discover',
      entityType: 'location',
      entityId: id,
      campaignId: row.campaignId,
      detail: status,
    });

    return redactSecret(toDomain(row), role);
  }
}
