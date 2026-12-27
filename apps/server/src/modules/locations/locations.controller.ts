import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import type { Response } from 'express';
import { LocationCreate, LocationUpdate } from '@campfire/schema';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { RequestUser } from '../../common/user.types';
import { CampaignAccessService } from '../membership/campaign-access.service';
import { ProposalRecordsService } from '../proposals/proposal-records.service';
import { Proposable } from '../../common/decorators/proposable.decorator';
import { LocationsService } from './locations.service';
import { LocationCreateDto, LocationUpdateDto, LocationDiscoverDto } from './locations.dto';
import { EncountersService } from '../encounters/encounters.service';
import { SessionMentionsService } from '../sessions/session-mentions.service';

@ApiTags('locations')
@Controller('campaigns/:campaignId/locations')
export class CampaignLocationsController {
  constructor(
    private readonly locations: LocationsService,
    private readonly access: CampaignAccessService,
    private readonly proposals: ProposalRecordsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List locations in a campaign', description: 'Requires campaign membership. dmSecret is stripped for non-dm.' })
  @ApiResponse({ status: 200, description: 'Locations in the campaign.' })
  async list(@Param('campaignId', ParseIntPipe) campaignId: number, @CurrentUser() user: RequestUser) {
    const role = await this.access.requireMember(user, campaignId);
    return this.locations.listForCampaign(campaignId, role);
  }

  @Post()
  @ApiOperation({ summary: 'Create a location', description: 'dm role required, unless `?proposed=true` — then any member may submit it as a pending proposal for a dm to approve/reject instead of writing directly.' })
  @ApiQuery({ name: 'proposed', required: false, type: Boolean, description: 'If true, creates a pending proposal instead of writing directly (any member may propose).' })
  @ApiResponse({ status: 201, description: 'Created location (direct write).' })
  @ApiResponse({ status: 202, description: 'Pending proposal created (proposed=true).' })
  @Proposable()
  async create(
    @Param('campaignId', ParseIntPipe) campaignId: number,
    @Body() body: LocationCreateDto,
    @Query('proposed') proposed: string | undefined,
    @CurrentUser() user: RequestUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (await this.access.requireWriteMode(user, campaignId, proposed)) {
      const role = await this.access.requireMemberOnWritableCampaign(user, campaignId, { notAGameChange: true });
      const validated = LocationCreate.parse(body);
      const proposal = await this.proposals.create(campaignId, 'location', null, 'create', validated, user, role);
      res.status(202);
      return { proposal };
    }
    const role = await this.access.requireRole(user, campaignId, 'dm');
    res.status(201);
    return this.locations.create(campaignId, body, user, role);
  }
}

@ApiTags('locations')
@Controller('locations')
export class LocationsController {
  constructor(
    private readonly locations: LocationsService,
    private readonly access: CampaignAccessService,
    private readonly proposals: ProposalRecordsService,
    private readonly encounters: EncountersService,
    private readonly sessionMentions: SessionMentionsService,
  ) {}

  @Get(':id')
  @ApiOperation({ summary: 'Get a location', description: 'Requires campaign membership. dmSecret is stripped for non-dm.' })
  @ApiResponse({ status: 200, description: 'Location.' })
  async get(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {
    const row = await this.access.visibleRow(user, 'Location', await this.locations.getRowOrThrow(id));
    const role = await this.access.requireMember(user, row.campaignId);
    const location = await this.locations.getOrThrow(id, role);
    const linkedEncounters = await this.encounters.listBacklinks(row.campaignId, { locationId: id }, role);
    const referencedInSessions = await this.sessionMentions.findReferencingSessions(row.campaignId, role, 'location', id);
    return { ...location, linkedEncounters, referencedInSessions };
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a location', description: 'dm role required, unless `?proposed=true` — then any member may submit it as a pending proposal.' })
  @ApiQuery({ name: 'proposed', required: false, type: Boolean, description: 'If true, creates a pending proposal instead of writing directly.' })
  @ApiResponse({ status: 200, description: 'Updated location (direct write).' })
  @ApiResponse({ status: 202, description: 'Pending proposal created (proposed=true).' })
  @Proposable()
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: LocationUpdateDto,
    @Query('proposed') proposed: string | undefined,
    @CurrentUser() user: RequestUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    const row = await this.access.visibleRow(user, 'Location', await this.locations.getRowOrThrow(id));
    if (await this.access.requireWriteMode(user, row.campaignId, proposed)) {
      const role = await this.access.requireMemberOnWritableCampaign(user, row.campaignId, { notAGameChange: true });
      const validated = LocationUpdate.parse(body);
      const proposal = await this.proposals.create(row.campaignId, 'location', id, 'update', validated, user, role, undefined, undefined, {
        expectedUpdatedAt: body.expectedUpdatedAt,
      });
      res.status(202);
      return { proposal };
    }
    const role = await this.access.requireRole(user, row.campaignId, 'dm');
    // Split off the optimistic-concurrency guard (#157) from the entity fields.
    const { expectedUpdatedAt, ...fields } = body;
    return this.locations.update(id, fields, user, role, { expectedUpdatedAt });
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Delete a location',
    description: 'dm role required, unless `?proposed=true` — then any member may submit a deletion as a pending proposal.',
  })
  @ApiQuery({ name: 'proposed', required: false, type: Boolean, description: 'If true, creates a pending delete proposal instead of deleting directly.' })
  @ApiResponse({ status: 200, description: 'Deleted (direct write).' })
  @ApiResponse({ status: 202, description: 'Pending delete proposal created (proposed=true).' })
  @Proposable()
  async remove(
    @Param('id', ParseIntPipe) id: number,
    @Query('proposed') proposed: string | undefined,
    @CurrentUser() user: RequestUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    const row = await this.access.visibleRow(user, 'Location', await this.locations.getRowOrThrow(id));
    if (await this.access.requireWriteMode(user, row.campaignId, proposed)) {
      const role = await this.access.requireMemberOnWritableCampaign(user, row.campaignId, { notAGameChange: true });
      const proposal = await this.proposals.create(row.campaignId, 'location', id, 'delete', {}, user, role);
      res.status(202);
      return { proposal };
    }
    const role = await this.access.requireRole(user, row.campaignId, 'dm');
    return this.locations.remove(id, user, role);
  }

  @Post(':id/restore')
  @ApiOperation({ summary: 'Restore a trashed location', description: 'dm role required. Undo a soft-delete (issue #116) — the location returns exactly as it was.' })
  @ApiResponse({ status: 201, description: 'Restored location.' })
  async restore(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {
    const row = await this.access.visibleRow(user, 'Location', await this.locations.getRowOrThrow(id, true));
    const role = await this.access.requireRole(user, row.campaignId, 'dm');
    return this.locations.restore(id, user, role);
  }

  @Post(':id/discover')
  @ApiOperation({ summary: 'Set a location\'s discovery status', description: "dm role required. status: 'unexplored' | 'explored' | 'current'." })
  @ApiResponse({ status: 201, description: 'Updated location.' })
  async discover(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: LocationDiscoverDto,
    @CurrentUser() user: RequestUser,
  ) {
    const row = await this.access.visibleRow(user, 'Location', await this.locations.getRowOrThrow(id));
    const role = await this.access.requireRole(user, row.campaignId, 'dm');
    return this.locations.discover(id, body.status, user, role);
  }
}
