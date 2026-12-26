import { BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import { isOsrSlug, listRulePackSources, previewOsrMigration, type RuleEntryType } from '@campfire/schema';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ServerRoles } from '../../common/decorators/server-roles.decorator';
import { type RequestUser } from '../../common/user.types';
import { RulesService } from './rules.service';
import { CampaignAccessService } from '../membership/campaign-access.service';
import { ProposalRecordsService } from '../proposals/proposal-records.service';
import { RulePackInstallDto, RulePackUploadDto, RuleEntryUpdateDto, HomebrewRuleEntryDto, HomebrewRuleEntryUpdateDto, HomebrewImportPreviewDto, HomebrewImportApplyDto } from './rules.dto';

function stringQueryValues(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringQueryValues);
  if (value && typeof value === 'object') return Object.values(value).flatMap(stringQueryValues);
  return [];
}

/**
 * Rule packs (Compendium backend). Reads (list packs, search, entry fetch, install-job
 * status) are open to any authenticated user — the Compendium screen is available to
 * players and DMs alike.
 *
 * Every mutation (install, upload, entry icon override, uninstall) is server-admin only
 * (issue #736): rule packs are SERVER-WIDE, so installing, uploading, or uninstalling one
 * affects every campaign on the server — not just the caller's. Previously a DM of any
 * campaign could mutate these global packs (issue #20); that let one campaign's DM change
 * content every other campaign sees. Mutations are now gated on real server-admin power
 * via @ServerRoles('admin') (the same check uninstall already used), so a scope-capped PAT
 * owned by an admin cannot inherit that power either.
 *
 * Install runs as a non-blocking background job — POST returns 202 with a job the UI polls
 * (issue #20); the gate is enforced before the job is enqueued.
 */
@ApiTags('rules')
@Controller('rules')
export class RulesController {
  constructor(private readonly rules: RulesService) {}

  @Get('packs')
  @ApiOperation({ summary: 'List installed rule packs', description: 'Any authenticated user.' })
  @ApiResponse({ status: 200, description: 'Installed rule packs.' })
  listPacks() {
    return this.rules.listPacks();
  }

  /**
   * Honesty metadata for every install source (issue #346): whether each system has a real
   * open source wired (`sourceKind: 'api'`, installs with no `url`) or has none and must be
   * uploaded (`sourceKind: 'manual-upload'`). The install picker (#347) uses this to offer a
   * one-click import where possible and steer to the upload path otherwise — rather than
   * showing a source that would fail. Open to any authenticated user (read-only).
   */
  @Get('sources')
  @ApiOperation({
    summary: 'List rule-pack install sources with honesty metadata',
    description: "Any authenticated user. Each source reports its sourceKind ('api' | 'manual-upload'), whether it installs without a `url`, its license, and (for manual-upload) a documented candidate source.",
  })
  @ApiResponse({ status: 200, description: 'Install sources and their metadata.' })
  listSources() {
    return listRulePackSources();
  }

  /**
   * Preview how combat math would change when migrating a campaign between OSR variants
   * (issue #765). Read-only — any authenticated user.
   */
  @Get('osr/migration-preview')
  @ApiOperation({
    summary: 'Preview OSR variant migration mechanics changes',
    description:
      'Any authenticated user. Compares native mechanics profiles (abilities, saves, AC, initiative) between two OSR rule-pack slugs.',
  })
  @ApiQuery({ name: 'from', required: true, description: 'Current rule-pack slug (e.g. basic-fantasy).' })
  @ApiQuery({ name: 'to', required: true, description: 'Target rule-pack slug (e.g. old-school-essentials).' })
  @ApiResponse({ status: 200, description: 'Migration preview with list of mechanics changes.' })
  osrMigrationPreview(@Query('from') from: string, @Query('to') to: string) {
    const fromSlug = from?.trim();
    const toSlug = to?.trim();
    if (!fromSlug || !toSlug) {
      throw new BadRequestException('Both "from" and "to" query parameters are required');
    }
    if (!isOsrSlug(fromSlug)) {
      throw new BadRequestException(`Unknown OSR variant slug: ${fromSlug}`);
    }
    if (!isOsrSlug(toSlug)) {
      throw new BadRequestException(`Unknown OSR variant slug: ${toSlug}`);
    }
    return previewOsrMigration(fromSlug, toSlug);
  }

  /**
   * Kicks off an open-content import as a background job and returns 202 with the job (issue
   * #20). The UI polls GET packs/install-jobs/:id for per-section progress and the final
   * result; `outcome` on the completed job is 'created' (fresh) or 'updated' (incremental
   * add, with `added`/`skippedExisting` counts).
   */
  @Post('packs/install')
  @ServerRoles('admin')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Install a rule pack from an open source (background job)',
    description:
      "Server admin only (packs are server-wide). `source` selects the importer: 'open5e' (D&D 5e, default), " +
      "'pf2e' (Pathfinder 2e), 'sf2e' (Starfinder 2e), 'pf1e' (Pathfinder 1e), 'starfinder', 'archmage' (13th Age), 'open-legend', " +
      "'osr' (retroclones — pass `system` to pick the variant, e.g. 'basic-fantasy'), 'cepheus' (Cepheus Engine 2D6 sci-fi SRD), or " +
      "'datasworn' (Ironsworn: Starforged, a CC-BY-4.0 reference-text pack). Sections are " +
      'validated per-source (a foreign section is rejected 400). open5e/pf2e/sf2e/open-legend/datasworn/cepheus have a wired live ' +
      'open source and install with no `url`; pf1e/starfinder/archmage/osr have no open source (#346, see ' +
      'GET /rules/sources) — install those via POST /rules/packs/upload or pass an explicit `url`. Returns 202 with a job to poll: ' +
      'the running one when the same install is already running.',
  })
  @ApiResponse({ status: 202, description: 'Install job accepted; poll packs/install-jobs/:id.' })
  @ApiResponse({ status: 400, description: 'Rejected — a section invalid for the source, or a required `url` was missing.' })
  async install(@Body() body: RulePackInstallDto, @CurrentUser() user: RequestUser) {
    // Dispatch by source (issues #295, #296-300, #345): each system routes to its own
    // importer + enqueue path; per-source section/URL validation happens synchronously
    // inside enqueueInstall (400 before a job is created).
    return this.rules.enqueueInstall(body, user);
  }

  /**
   * Generic open-licensed dataset upload (issue #19): install a JSON rule pack for any
   * system (not just Open5e). Runs as the same kind of background job as Open5e install.
   * A non-open license is rejected synchronously with 400 before the job is enqueued.
   */
  @Post('packs/upload')
  @ServerRoles('admin')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Upload a generic open-licensed rule pack (background job)', description: 'Server admin only (packs are server-wide). The pack must carry an open license (OGL/ORC/CC/public domain). Returns 202 with an install job to poll.' })
  @ApiResponse({ status: 202, description: 'Install job accepted; poll packs/install-jobs/:id.' })
  @ApiResponse({ status: 400, description: 'Rejected — not an open license, or malformed payload.' })
  async upload(@Body() body: RulePackUploadDto, @CurrentUser() user: RequestUser) {
    return this.rules.enqueueUploadInstall(body, user);
  }

  @Get('packs/install-jobs')
  @ApiOperation({ summary: 'List install-job history', description: 'Any authenticated user. Returns the newest persisted import jobs (default limit 50).' })
  @ApiResponse({ status: 200, description: 'Import job history.' })
  listJobs() {
    return this.rules.listJobs();
  }

  @Get('packs/install-jobs/:id')
  @ApiOperation({ summary: 'Get install-job status', description: 'Any authenticated user. Poll for per-section progress and the final result of an install/upload.' })
  @ApiResponse({ status: 200, description: 'Install job status.' })
  @ApiResponse({ status: 404, description: 'No such job (or it was pruned after completion).' })
  getJob(@Param('id') id: string) {
    return this.rules.getJobOrThrow(id);
  }

  @Post('packs/install-jobs/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @ServerRoles('admin')
  @ApiOperation({ summary: 'Cancel a running or queued install job', description: 'Server admin only.' })
  @ApiResponse({ status: 200, description: 'Job cancelled.' })
  @ApiResponse({ status: 400, description: 'Job is already in a terminal state.' })
  @ApiResponse({ status: 404, description: 'No such job.' })
  cancelJob(@Param('id') id: string) {
    return this.rules.cancelJob(id);
  }

  @Post('packs/install-jobs/:id/retry')
  @ServerRoles('admin')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Retry a failed or cancelled install job', description: 'Server admin only. Creates a new job with the same input.' })
  @ApiResponse({ status: 202, description: 'Retry job accepted.' })
  @ApiResponse({ status: 400, description: 'Job cannot be retried.' })
  @ApiResponse({ status: 404, description: 'No such job.' })
  retryJob(@Param('id') id: string, @CurrentUser() user: RequestUser) {
    return this.rules.retryJob(id, user);
  }

  @Delete('packs/:id')
  @ServerRoles('admin')
  @ApiOperation({ summary: 'Uninstall a rule pack', description: 'Server-admin only. Removes an unused pack and its entries; packs selected by campaigns are blocked to avoid silently changing live campaign rules.' })
  @ApiResponse({ status: 200, description: 'Uninstalled.' })
  @ApiResponse({ status: 409, description: 'Pack is selected by one or more campaigns and cannot be uninstalled.' })
  async uninstall(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {
    await this.rules.uninstall(id, user);
    return { ok: true };
  }

  @Get('search')
  @ApiOperation({
    summary: 'Search rule entries',
    description:
      'Any authenticated user. Searches across all installed packs unless `pack` is given. ' +
      'Returns a paginated page (`items`, `total`, `hasMore`, optional `nextCursor`) — default ' +
      'page size 50, max 100. Empty `q` browses with stable name+id order; continue with `cursor` ' +
      'from a previous `nextCursor` (issue #613).',
  })
  @ApiQuery({ name: 'q', required: false, description: 'Free-text search against entry name/summary. Empty returns all (subject to type/pack filters).' })
  @ApiQuery({ name: 'type', required: false, enum: ['spell', 'monster', 'hazard', 'item', 'class', 'race', 'feat', 'condition', 'section', 'other'], description: 'Filter to one entry type.' })
  @ApiQuery({ name: 'pack', required: false, isArray: true, description: 'Filter by pack slug. Repeat the parameter to search a union without delimiter ambiguity.' })
  @ApiQuery({ name: 'packs', required: false, description: 'Legacy comma-separated pack slugs. Prefer repeated `pack` parameters.' })
  @ApiQuery({ name: 'homebrewOnly', required: false, type: Boolean, description: 'With campaignId, exclude global packs and search only that campaign\'s homebrew.' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Page size (default 50, max 100).' })
  @ApiQuery({ name: 'cursor', required: false, description: 'Opaque cursor from a previous page\'s nextCursor.' })
  @ApiQuery({ name: 'campaignId', required: false, type: Number, description: 'Campaign ID to include campaign homebrew for members.' })
  @ApiResponse({ status: 200, description: 'Paginated matching rule entries (`items`, `total`, `hasMore`, `nextCursor?`).' })
  search(
    @Query('q') q: string | undefined,
    @Query('type') type: string | undefined,
    @Query('pack') pack: unknown,
    @Query('packs') packs: unknown,
    @Query('homebrewOnly') homebrewOnlyStr: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @Query('campaignId') campaignIdStr: string | undefined,
    @CurrentUser() user: RequestUser,
  ) {
    let parsedLimit: number | undefined;
    if (limit !== undefined && limit !== '') {
      const n = Number(limit);
      if (!Number.isInteger(n) || n < 1) {
        throw new BadRequestException('`limit` must be a positive integer');
      }
      parsedLimit = n;
    }
    let campaignId: number | undefined;
    if (campaignIdStr !== undefined && campaignIdStr !== '') {
      const n = Number(campaignIdStr);
      if (!Number.isInteger(n) || n < 1) {
        throw new BadRequestException('`campaignId` must be a positive integer');
      }
      campaignId = n;
    }
    const repeatedPacks = stringQueryValues(pack);
    const legacyPacks = stringQueryValues(packs).flatMap((value) => value.split(','));
    const parsedPacks = pack === undefined && packs === undefined
      ? undefined
      : [...new Set([...repeatedPacks, ...legacyPacks].map((slug) => slug.trim()).filter(Boolean))];
    if (parsedPacks && parsedPacks.length === 0) {
      throw new BadRequestException('`packs` must contain at least one pack slug');
    }
    // Campaigns may select one primary plus the schema maximum of 50 supplemental packs.
    if (parsedPacks && parsedPacks.length > 51) {
      throw new BadRequestException('`packs` may contain at most 51 pack slugs');
    }
    if (parsedPacks?.some((slug) => slug.length > 80)) {
      throw new BadRequestException('Each `packs` slug must be at most 80 characters');
    }
    if (homebrewOnlyStr !== undefined && homebrewOnlyStr !== 'true' && homebrewOnlyStr !== 'false') {
      throw new BadRequestException('`homebrewOnly` must be true or false');
    }
    const homebrewOnly = homebrewOnlyStr === 'true';
    if (homebrewOnly && campaignId === undefined) {
      throw new BadRequestException('`homebrewOnly=true` requires `campaignId`');
    }
    if (homebrewOnly && parsedPacks !== undefined) {
      throw new BadRequestException('`homebrewOnly=true` cannot be combined with `pack` or `packs`');
    }
    return this.rules.search({
      q: q ?? '',
      type: type as RuleEntryType | undefined,
      packs: parsedPacks,
      ...(homebrewOnly ? { homebrewOnly: true } : {}),
      cursor,
      limit: parsedLimit,
      campaignId,
    }, undefined, user);
  }

  @Get('entries/:id')
  @ApiOperation({ summary: 'Get a rule entry', description: 'Any authenticated user. Pass optional campaignId for member homebrew resolution.' })
  @ApiQuery({ name: 'campaignId', required: false, type: Number, description: 'Campaign ID to resolve campaign homebrew for members.' })
  @ApiResponse({ status: 200, description: 'Rule entry.' })
  getEntry(
    @Param('id', ParseIntPipe) id: number,
    @Query('campaignId') campaignIdStr: string | undefined,
    @CurrentUser() user: RequestUser,
  ) {
    let campaignId: number | undefined;
    if (campaignIdStr !== undefined && campaignIdStr !== '') {
      const n = Number(campaignIdStr);
      if (!Number.isInteger(n) || n < 1) {
        throw new BadRequestException('`campaignId` must be a positive integer');
      }
      campaignId = n;
    }
    return this.rules.getEntryOrThrow(id, campaignId, user);
  }

  /**
   * Set the manual icon override on a rule entry (issue #305). Server-admin only, same gate
   * as install/uninstall (issue #736): compendium packs are server-wide, so editing an entry
   * affects every campaign using the pack. Reads stay open to everyone; only this edit is gated.
   */
  @Patch('entries/:id')
  @ServerRoles('admin')
  @ApiOperation({ summary: 'Update a rule entry', description: 'Server admin only. Sets the manual icon override.' })
  @ApiResponse({ status: 200, description: 'Updated rule entry.' })
  async updateEntry(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: RuleEntryUpdateDto,
  ) {
    return this.rules.updateEntry(id, body);
  }
}

/** Campaign-scoped private compendium authoring. Kept separate from global /rules. */
@ApiTags('campaign homebrew')
@Controller('campaigns/:campaignId/homebrew')
export class CampaignHomebrewController {
  constructor(private readonly rules: RulesService, private readonly access: CampaignAccessService, private readonly proposals: ProposalRecordsService) {}

  @Get()
  @ApiOperation({ summary: 'List campaign homebrew', description: 'Requires campaign membership. Returns non-archived private homebrew unless includeArchived=true.' })
  list(@Param('campaignId', ParseIntPipe) campaignId: number, @Query('includeArchived') includeArchived: string | undefined, @CurrentUser() user: RequestUser) {
    return this.rules.listCampaignHomebrew(campaignId, user, includeArchived === 'true');
  }
  @Post()
  @ApiOperation({ summary: 'Create campaign homebrew', description: 'DM creates directly; non-DM (or proposed=true) submits a rule_entry create proposal for review.' })
  async create(@Param('campaignId', ParseIntPipe) campaignId: number, @Body() body: HomebrewRuleEntryDto, @Query('proposed') proposed: string | undefined, @CurrentUser() user: RequestUser) {
    const mustPropose = await this.access.requireWriteMode(user, campaignId, proposed);
    const role = await this.access.requireMemberOnWritableCampaign(user, campaignId, { notAGameChange: mustPropose });
    if (role !== 'dm' || mustPropose) return this.proposals.create(campaignId, 'rule_entry', null, 'create', body as unknown as Record<string, unknown>, user, role);
    return this.rules.createCampaignHomebrew(campaignId, body, user);
  }
  @Post('import/preview')
  @ApiOperation({ summary: 'Preview campaign homebrew import', description: 'Dry-run import and report slug conflicts. Requires campaign membership.' })
  previewImport(@Param('campaignId', ParseIntPipe) campaignId: number, @Body() body: HomebrewImportPreviewDto, @CurrentUser() user: RequestUser) { return this.rules.previewHomebrewImport(campaignId, body, user); }
  @Post('import/apply')
  @ApiOperation({ summary: 'Apply campaign homebrew import', description: 'DM write. Applies a validated import with skip, replace, or duplicate conflict handling.' })
  applyImport(@Param('campaignId', ParseIntPipe) campaignId: number, @Body() body: HomebrewImportApplyDto, @CurrentUser() user: RequestUser) { return this.rules.applyHomebrewImport(campaignId, body, user); }
  @Get(':id/revisions')
  @ApiOperation({ summary: 'List homebrew revisions', description: 'Requires campaign membership. Returns immutable revisions for one campaign homebrew entry.' })
  revisions(@Param('campaignId', ParseIntPipe) campaignId: number, @Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) { return this.rules.homebrewRevisions(campaignId, id, user); }
  @Post(':id/duplicate')
  @ApiOperation({ summary: 'Duplicate campaign homebrew', description: 'DM write. Creates a copy with a new slug.' })
  duplicate(@Param('campaignId', ParseIntPipe) campaignId: number, @Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) { return this.rules.duplicateCampaignHomebrew(campaignId, id, user); }
  @Post(':id/archive')
  @ApiOperation({ summary: 'Archive campaign homebrew', description: 'DM write. Soft-archives a private homebrew entry.' })
  archive(@Param('campaignId', ParseIntPipe) campaignId: number, @Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) { return this.rules.archiveCampaignHomebrew(campaignId, id, user); }
  @Patch(':id')
  @ApiOperation({ summary: 'Update campaign homebrew', description: 'DM updates directly; non-DM (or proposed=true) submits a rule_entry update proposal for review.' })
  async update(@Param('campaignId', ParseIntPipe) campaignId: number, @Param('id', ParseIntPipe) id: number, @Body() body: HomebrewRuleEntryUpdateDto, @Query('proposed') proposed: string | undefined, @CurrentUser() user: RequestUser) { const mustPropose = await this.access.requireWriteMode(user, campaignId, proposed); const role = await this.access.requireMemberOnWritableCampaign(user, campaignId, { notAGameChange: mustPropose }); if (role !== 'dm' || mustPropose) return this.proposals.create(campaignId, 'rule_entry', id, 'update', body as Record<string, unknown>, user, role); return this.rules.updateCampaignHomebrew(campaignId, id, body as Record<string, unknown>, user); }
  @Get(':id')
  @ApiOperation({ summary: 'Get campaign homebrew', description: 'Requires campaign membership. Returns one private homebrew entry by id.' })
  get(@Param('campaignId', ParseIntPipe) campaignId: number, @Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) { return this.rules.getCampaignHomebrew(campaignId, id, user); }
}
