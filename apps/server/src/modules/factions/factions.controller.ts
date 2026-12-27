import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Res } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { FactionCreate, FactionUpdate } from '@campfire/schema';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { RequestUser } from '../../common/user.types';
import { CampaignAccessService } from '../membership/campaign-access.service';
import { SessionMentionsService } from '../sessions/session-mentions.service';
import { FactionsService } from './factions.service';
import { FactionCreateDto, FactionUpdateDto, FactionReputationDto } from './factions.dto';

@ApiTags('factions')
@Controller('campaigns/:campaignId/factions')
export class CampaignFactionsController {
  constructor(
    private readonly factions: FactionsService,
    private readonly access: CampaignAccessService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List factions in a campaign', description: 'Requires campaign membership. dmSecret is stripped and hidden factions dropped for non-dm.' })
  @ApiResponse({ status: 200, description: 'Factions in the campaign.' })
  async list(@Param('campaignId', ParseIntPipe) campaignId: number, @CurrentUser() user: RequestUser) {
    const role = await this.access.requireMember(user, campaignId);
    return this.factions.listForCampaign(campaignId, role);
  }

  @Post()
  @ApiOperation({ summary: 'Create a faction', description: 'dm role required.' })
  @ApiResponse({ status: 201, description: 'Created faction.' })
  async create(
    @Param('campaignId', ParseIntPipe) campaignId: number,
    @Body() body: FactionCreateDto,
    @CurrentUser() user: RequestUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    const role = await this.access.requireRole(user, campaignId, 'dm');
    const validated = FactionCreate.parse(body);
    res.status(201);
    return this.factions.create(campaignId, validated, user, role);
  }
}

@ApiTags('factions')
@Controller('factions')
export class FactionsController {
  constructor(
    private readonly factions: FactionsService,
    private readonly access: CampaignAccessService,
    private readonly sessionMentions: SessionMentionsService,
  ) {}

  @Get(':id')
  @ApiOperation({ summary: 'Get a faction (with its member NPCs)', description: 'Requires campaign membership. dmSecret is stripped for non-dm; a hidden faction 404s for non-dm.' })
  @ApiResponse({ status: 200, description: 'Faction with members.' })
  async get(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {
    const row = await this.access.visibleRow(user, 'Faction', await this.factions.getRowOrThrow(id));
    const role = await this.access.requireMember(user, row.campaignId);
    const faction = await this.factions.getWithMembersOrThrow(id, role);
    const referencedInSessions = await this.sessionMentions.findReferencingSessions(row.campaignId, role, 'faction', id);
    return { ...faction, referencedInSessions };
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a faction', description: 'dm role required.' })
  @ApiResponse({ status: 200, description: 'Updated faction.' })
  @ApiResponse({ status: 409, description: 'Stale expectedUpdatedAt — another edit landed first (STALE_WRITE).' })
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: FactionUpdateDto,
    @CurrentUser() user: RequestUser,
  ) {
    const row = await this.access.visibleRow(user, 'Faction', await this.factions.getRowOrThrow(id));
    const role = await this.access.requireRole(user, row.campaignId, 'dm');
    // Split off the optimistic-concurrency guard (#157) from the entity fields.
    const { expectedUpdatedAt, ...fields } = body;
    const validated = FactionUpdate.parse(fields);
    return this.factions.update(id, validated, user, role, { expectedUpdatedAt });
  }

  @Patch(':id/reputation')
  @ApiOperation({
    summary: 'Adjust a faction party-reputation',
    description: 'dm role required. Pass `delta` to bump the score, `reputation` to set it outright, and/or `standing` to set the label.',
  })
  @ApiResponse({ status: 200, description: 'Updated faction.' })
  async setReputation(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: FactionReputationDto,
    @CurrentUser() user: RequestUser,
  ) {
    const row = await this.access.visibleRow(user, 'Faction', await this.factions.getRowOrThrow(id));
    const role = await this.access.requireRole(user, row.campaignId, 'dm');
    return this.factions.adjustReputation(id, body, user, role);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete (trash) a faction', description: 'dm role required. Soft-delete (issue #701) — moves the faction to the campaign Trash; member NPC links and revisions survive for restore.' })
  @ApiResponse({ status: 200, description: 'Trashed.' })
  async remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {
    const row = await this.access.visibleRow(user, 'Faction', await this.factions.getRowOrThrow(id));
    const role = await this.access.requireRole(user, row.campaignId, 'dm');
    return this.factions.remove(id, user, role);
  }

  @Post(':id/restore')
  @ApiOperation({ summary: 'Restore a trashed faction', description: 'dm role required. Undo a soft-delete (issue #701) — the faction returns exactly as it was.' })
  @ApiResponse({ status: 201, description: 'Restored faction.' })
  async restore(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {
    const row = await this.access.visibleRow(user, 'Faction', await this.factions.getRowOrThrow(id, true));
    const role = await this.access.requireRole(user, row.campaignId, 'dm');
    return this.factions.restore(id, user, role);
  }
}
