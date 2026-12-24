import { applyDecorators, type CanActivate, ForbiddenException, Inject, mixin, UseGuards } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { sql, type SQL } from 'drizzle-orm';
import { DB, type DrizzleDb } from '../db/db.module';
import { campaignModuleInstalls, playVenues, scheduledSessions, scheduleTemplates, sessionSeries } from '../db/schema';
import { scheduleOrganizedPlaySql } from '../modules/sessions/scheduling-queries';
import { ERROR_RESPONSE_CONTENT } from './openapi-error-schemas';

/**
 * Features no page of the app leads to (issue #2321). They are off unless the server
 * owner sets `LEGACY_FEATURES_ENABLED`, or the database already holds data of that one
 * feature, so an update never takes away something that is in use.
 */
function legacyFeaturesEnabled(): boolean {
  const raw = process.env.LEGACY_FEATURES_ENABLED?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * Refuses every route of a controller while the feature is off. The data is looked up on
 * each request rather than once at start, because restoring a backup replaces the database
 * of a running server.
 */
function legacyFeature(name: string, hasData: SQL) {
  const offMessage = `This feature (${name}) is turned off on this server. The server owner can turn it on by setting LEGACY_FEATURES_ENABLED=1 and restarting the server.`;

  class LegacyFeatureGuard implements CanActivate {
    constructor(@Inject(DB) private readonly db: DrizzleDb) {}

    canActivate(): boolean {
      if (legacyFeaturesEnabled() || this.db.get<{ found: number }>(sql`SELECT (${hasData}) AS found`).found) return true;
      throw new ForbiddenException(offMessage);
    }
  }

  return applyDecorators(
    UseGuards(mixin(LegacyFeatureGuard)),
    ApiResponse({
      status: 403,
      description: `Not allowed, or this feature (${name}) is turned off. It is off by default; LEGACY_FEATURES_ENABLED=1 turns it on, and it stays on while the server holds data of it.`,
      content: ERROR_RESPONSE_CONTENT,
    }),
  );
}

export const CampaignModulesFeature = legacyFeature(
  'campaign modules',
  sql`EXISTS (SELECT 1 FROM ${campaignModuleInstalls})`,
);

/**
 * A one-off game night can hold a room, a running DM or a seat limit without any venue or
 * series left, and moving it is only possible through these routes, so such nights count too.
 */
export const OrganizedPlayFeature = legacyFeature(
  'organized play',
  sql`EXISTS (SELECT 1 FROM ${playVenues})
    OR EXISTS (SELECT 1 FROM ${sessionSeries})
    OR EXISTS (SELECT 1 FROM ${scheduleTemplates})
    OR EXISTS (SELECT 1 FROM ${scheduledSessions} WHERE ${scheduleOrganizedPlaySql()} OR ${scheduledSessions.capacity} != 0)`,
);
