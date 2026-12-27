import { NotFoundException } from '@nestjs/common';
import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm';
import type { EntityType, Role } from '@campfire/schema';
import type { DrizzleDb } from '../db/db.module';
import { attachments, campaigns, characters, encounters, factions, locations, npcs, quests, sessions, timelineEvents } from '../db/schema';
import { notDeleted } from './soft-delete';

/**
 * Anchored-entity secrecy gate (issue #230). Before listing/posting on
 * (entityType, entityId) — and before editing/deleting/REPORTING a comment anchored
 * to one — the caller must be able to SEE that entity. We resolve it within THIS
 * campaign and apply the SAME rule the entity's own GET uses (issue #42): a hidden
 * quest/npc/faction/encounter or an unexplored location is 404 for a non-DM, indistinguishable
 * from a nonexistent one — so a thread can never leak that a secret entity exists (or
 * expose its comments). Types with no entity-level secrecy (session, character,
 * campaign) are visible to any member; a nonexistent, trashed, or
 * foreign-campaign anchor 404s for everyone (a comment can only hang off a live entity
 * in its own campaign). The 404 message is uniform so a hidden entity is byte-for-byte
 * a missing one.
 *
 * Lifted verbatim out of CommentsService into `common/` for issue #601: the moderation
 * module must apply the identical rule when authorizing "may this reporter report this
 * comment" — reporting must never become a probe for hidden entities — and calling
 * back into CommentsService would create a circular dependency (CommentsService now
 * depends on ModerationService for pre-mutation evidence capture). CommentsService
 * keeps a thin private delegate so its existing call sites and comments are unchanged.
 */
export async function assertAnchorVisible(
  db: DrizzleDb,
  campaignId: number,
  entityType: EntityType,
  entityId: number,
  role: Role,
): Promise<void> {
  const names = await visibleAnchorNames(db, campaignId, entityType, [entityId], role);
  if (!names.has(entityId)) throw new NotFoundException(`${entityType} ${entityId} not found`);
}

/** What {@link visibleAnchorNames} can look up: all that notes and comments hang on, timeline events and files. */
export type NamedThing = EntityType | 'timeline_event' | 'attachment';

/**
 * The names of those things with these numbers that the caller may see. A hidden, trashed, foreign
 * or missing one is absent, so nothing tells which of these it is. Whatever looks up a name, or
 * decides whether to hand out a number, asks here.
 */
export async function visibleAnchorNames(
  db: DrizzleDb,
  campaignId: number,
  entityType: NamedThing,
  entityIds: number[],
  role: Role,
): Promise<Map<number, string>> {
  type Hideable = typeof quests | typeof npcs | typeof factions | typeof encounters | typeof timelineEvents;
  const live = (t: Hideable | typeof locations | typeof sessions | typeof characters) =>
    and(eq(t.campaignId, campaignId), inArray(t.id, entityIds), notDeleted(t.deletedAt));
  const shown = (t: Hideable) =>
    role === 'dm' ? live(t) : and(live(t), eq(t.hidden, false));
  const read = (): Promise<Array<{ id: number; name: string }>> => {
    switch (entityType) {
      case 'quest':
        return db.select({ id: quests.id, name: quests.title }).from(quests).where(shown(quests)).execute();
      case 'npc':
        return db.select({ id: npcs.id, name: npcs.name }).from(npcs).where(shown(npcs)).execute();
      case 'faction':
        return db.select({ id: factions.id, name: factions.name }).from(factions).where(shown(factions)).execute();
      case 'encounter':
        return db.select({ id: encounters.id, name: encounters.name }).from(encounters).where(shown(encounters)).execute();
      case 'timeline_event':
        return db.select({ id: timelineEvents.id, name: timelineEvents.title }).from(timelineEvents).where(shown(timelineEvents)).execute();
      case 'attachment':
        return db
          .select({ id: attachments.id, name: attachments.filename })
          .from(attachments)
          .where(and(eq(attachments.campaignId, campaignId), inArray(attachments.id, entityIds), role === 'dm' ? undefined : eq(attachments.hidden, false)))
          .execute();
      case 'location':
        // Unexplored = hidden from non-DM (mirrors LocationsService.isHiddenFrom, issue #42).
        return db
          .select({ id: locations.id, name: locations.name })
          .from(locations)
          .where(role === 'dm' ? live(locations) : and(live(locations), ne(locations.status, 'unexplored')))
          .execute();
      case 'session':
        return db
          .select({ id: sessions.id, name: sql<string>`coalesce(nullif(${sessions.title}, ''), 'Session ' || ${sessions.number})` })
          .from(sessions)
          .where(live(sessions))
          .execute();
      case 'character':
        return db.select({ id: characters.id, name: characters.name }).from(characters).where(live(characters)).execute();
      case 'campaign':
        // Only the campaign itself; a foreign campaign's number is one that does not exist.
        return db
          .select({ id: campaigns.id, name: campaigns.name })
          .from(campaigns)
          .where(and(eq(campaigns.id, campaignId), inArray(campaigns.id, entityIds), notDeleted(campaigns.deletedAt)))
          .execute();
    }
  };
  return new Map((await read()).map(({ id, name }) => [id, name]));
}

/** {@link visibleAnchorNames} for rows that point at things of several types, by `type:id`. */
export async function anchorNamesFor(
  db: DrizzleDb,
  campaignId: number,
  rows: ReadonlyArray<{ entityType: string | null; entityId: number | null }>,
  role: Role,
): Promise<Map<string, string>> {
  const idsByType = new Map<NamedThing, Set<number>>();
  for (const { entityType, entityId } of rows) {
    if (!entityType || entityId == null) continue;
    const type = entityType as NamedThing;
    idsByType.set(type, (idsByType.get(type) ?? new Set()).add(entityId));
  }
  const names = new Map<string, string>();
  for (const [type, ids] of idsByType) {
    for (const [id, name] of await visibleAnchorNames(db, campaignId, type, [...ids], role)) names.set(`${type}:${id}`, name);
  }
  return names;
}

/** The fields in which one thing carries the number of another that players may not see. */
export const LINKED_THINGS = {
  quest: { parentId: 'quest', giverNpcId: 'npc' },
  npc: { locationId: 'location', factionId: 'faction' },
  location: { parentId: 'location' },
  campaign: { currentLocationId: 'location', mapAttachmentId: 'attachment' },
} as const satisfies Partial<Record<EntityType, Record<string, NamedThing>>>;

/**
 * The rows with every link to a thing the caller may not see set to null, as if there were none.
 * `links` says which field points at what. A DM gets the rows as they are.
 */
export async function withoutUnseenLinks<T extends object>(
  db: DrizzleDb,
  campaignId: number,
  rows: T[],
  links: Partial<Record<keyof T, NamedThing>>,
  role: Role,
): Promise<T[]> {
  if (role === 'dm') return rows;
  let out = rows;
  for (const [field, type] of Object.entries(links) as Array<[keyof T, NamedThing]>) {
    const ids = [...new Set(rows.map((row) => row[field]).filter((id): id is T[keyof T] & number => typeof id === 'number'))];
    if (ids.length === 0) continue;
    const seen = await visibleAnchorNames(db, campaignId, type, ids, role);
    out = out.map((row) => (typeof row[field] === 'number' && !seen.has(row[field]) ? { ...row, [field]: null } : row));
  }
  return out;
}

/**
 * SQL form of {@link assertAnchorVisible}. Search uses this for comments because
 * its FTS candidate query must reject an inaccessible anchor before it can return
 * a matching comment snippet. Keeping the predicates here with the direct-read
 * gate prevents comment search and direct comment reads from drifting apart.
 */
export function anchorVisibilitySql(
  entityType: SQL,
  entityId: SQL,
  campaignId: SQL,
  role: Role,
): SQL {
  const questVisible = role === 'dm' ? sql`` : sql`AND cq.hidden = 0`;
  const npcVisible = role === 'dm' ? sql`` : sql`AND cn.hidden = 0`;
  const factionVisible = role === 'dm' ? sql`` : sql`AND cf.hidden = 0`;
  const locationVisible = role === 'dm' ? sql`` : sql`AND cl.status <> 'unexplored'`;
  const encounterVisible = role === 'dm' ? sql`` : sql`AND ce.hidden = 0`;

  return sql`(
    (${entityType} = 'quest' AND EXISTS (
      SELECT 1 FROM quests cq
      WHERE cq.id = ${entityId} AND cq.campaign_id = ${campaignId} AND cq.deleted_at IS NULL ${questVisible}
    ))
    OR (${entityType} = 'npc' AND EXISTS (
      SELECT 1 FROM npcs cn
      WHERE cn.id = ${entityId} AND cn.campaign_id = ${campaignId} AND cn.deleted_at IS NULL ${npcVisible}
    ))
    OR (${entityType} = 'faction' AND EXISTS (
      SELECT 1 FROM factions cf
      WHERE cf.id = ${entityId} AND cf.campaign_id = ${campaignId} AND cf.deleted_at IS NULL ${factionVisible}
    ))
    OR (${entityType} = 'location' AND EXISTS (
      SELECT 1 FROM locations cl
      WHERE cl.id = ${entityId} AND cl.campaign_id = ${campaignId} AND cl.deleted_at IS NULL ${locationVisible}
    ))
    OR (${entityType} = 'session' AND EXISTS (
      SELECT 1 FROM sessions cs WHERE cs.id = ${entityId} AND cs.campaign_id = ${campaignId} AND cs.deleted_at IS NULL
    ))
    OR (${entityType} = 'character' AND EXISTS (
      SELECT 1 FROM characters cch WHERE cch.id = ${entityId} AND cch.campaign_id = ${campaignId} AND cch.deleted_at IS NULL
    ))
    OR (${entityType} = 'encounter' AND EXISTS (
      SELECT 1 FROM encounters ce
      WHERE ce.id = ${entityId} AND ce.campaign_id = ${campaignId} AND ce.deleted_at IS NULL ${encounterVisible}
    ))
    OR (${entityType} = 'campaign' AND ${entityId} = ${campaignId} AND EXISTS (
      SELECT 1 FROM campaigns cc WHERE cc.id = ${campaignId} AND cc.deleted_at IS NULL
    ))
  )`;
}
