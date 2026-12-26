import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, Post, Put } from '@nestjs/common';
import { ApiBody, ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { NoConnectedApps } from '../../common/decorators/proposable.decorator';
import type { RequestUser } from '../../common/user.types';
import { CampaignAccessService } from '../membership/campaign-access.service';
import { AiProviderConfigService } from './ai-provider-config.service';
import {
  AiProviderConfigUpdateDto,
  AI_PROVIDER_TEST_REQUEST_OPENAPI_SCHEMA,
  AiProviderTestRequestDto,
  AiProviderTestResultDto,
} from './ai-provider-config.dto';

/**
 * Per-campaign AI provider override (issue #310) — DM only. Choosing or changing it takes a DM with
 * their own seat: a provider outlasts lent DM rights, and everything the AI is told goes to it.
 *
 * A campaign override falls back to the server default (see
 * AiProviderConfigService.resolveEffectiveConfig). The stored API key is write-only:
 * PUT accepts it, GET returns only a redacted view. Writes are additionally capped by
 * the server admin's model allowlist (enforced in the service).
 */
@ApiTags('ai-provider')
@NoConnectedApps()
@Controller('campaigns/:id/ai-provider')
export class AiProviderCampaignConfigController {
  constructor(
    private readonly configs: AiProviderConfigService,
    private readonly access: CampaignAccessService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Get the per-campaign AI provider override',
    description:
      'DM only. Redacted: the API key is never returned — only `configured`, `keyLast4`, and non-secret credential source/readiness.',
  })
  @ApiResponse({ status: 200, description: 'The redacted campaign override, or null when unset.' })
  async get(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {
    await this.access.requireRole(user, id, 'dm', { allowArchived: true });
    return this.configs.getCampaignView(id);
  }

  @Get('effective')
  @ApiOperation({
    summary: 'Get the non-secret effective AI provider indicator for a campaign',
    description:
      'DM only. Returns which provider is in effect and whether it comes from the server default or a campaign ' +
      'override, plus non-secret credential source/readiness. Carries NO key material — this lets a DM (who ' +
      'cannot read the admin-only server config) render the effective-provider status line.',
  })
  @ApiResponse({ status: 200, description: 'The non-secret effective-provider view.' })
  async effective(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {
    await this.access.requireRole(user, id, 'dm', { allowArchived: true });
    return this.configs.getEffectiveView(id);
  }

  @Put()
  @ApiOperation({
    summary: 'Set the per-campaign AI provider override',
    description:
      'DM only. Needs a DM with their own seat; a guest DM grant is not enough. ' +
      '`apiKey` is write-only (omit to keep, value to set/rotate, "" to clear). A stored key cannot be ' +
      'kept when `providerType` or `baseUrl` changes: send it again (else 400). If the server admin has ' +
      'restricted `allowedModels`, the chosen `model` must be one of them (else 400).',
  })
  @ApiResponse({ status: 200, description: 'The updated (redacted) override.' })
  @ApiResponse({ status: 400, description: 'Model not in the server admin allowlist, or the stored key must be sent again.' })
  async put(@Param('id', ParseIntPipe) id: number, @Body() body: AiProviderConfigUpdateDto, @CurrentUser() user: RequestUser) {
    await this.access.requirePermanentDm(user, id);
    return this.configs.putCampaign(id, body, user);
  }

  @Get('fallback')
  @ApiOperation({
    summary: 'Get the per-campaign FALLBACK AI provider override',
    description:
      'DM only (#1052). Redacted exactly like the primary — the API key is never returned. Null when unset, which ' +
      'is the default: failover is opt-in. A campaign fallback takes precedence over a server fallback, and a ' +
      'KEYLESS campaign fallback inherits the SERVER FALLBACK\'s key, base URL, and provider type — never the ' +
      'server PRIMARY\'s, which would ship one slot\'s credential to the other slot\'s endpoint (#373).',
  })
  @ApiResponse({ status: 200, description: 'The redacted fallback override, or null when unset.' })
  async getFallback(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {
    await this.access.requireRole(user, id, 'dm', { allowArchived: true });
    return this.configs.getCampaignFallbackView(id);
  }

  @Put('fallback')
  @ApiOperation({
    summary: 'Set the per-campaign FALLBACK AI provider override',
    description:
      'DM only (#1052). Needs a DM with their own seat; a guest DM grant is not enough. Used ONLY after the primary exhausts its bounded retries on a TRANSIENT failure (429 / 5xx / ' +
      'transport / timeout). It is never used for a deterministic one — a bad key, a malformed request, a context ' +
      'overflow, or a CONTENT REFUSAL is not retried and is never failed over, because asking a second vendor the ' +
      'same question a first one declined is a safety bypass, not resilience. It is also never used once narration ' +
      'has reached the table, so failover cannot rewrite what players just read. The chosen `model` is validated ' +
      'against the server admin allowlist, and a stored key cannot be kept for a changed `providerType` or `baseUrl`, ' +
      'exactly like the primary.',
  })
  @ApiResponse({ status: 200, description: 'The updated (redacted) fallback override.' })
  @ApiResponse({ status: 400, description: 'Model not in the server admin allowlist, or the stored key must be sent again.' })
  async putFallback(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: AiProviderConfigUpdateDto,
    @CurrentUser() user: RequestUser,
  ) {
    await this.access.requirePermanentDm(user, id);
    return this.configs.putCampaignFallback(id, body, user);
  }

  @Delete('fallback')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Delete the per-campaign FALLBACK AI provider override',
    description: 'DM only (#1052). Needs a DM with their own seat; a guest DM grant is not enough. Leaves the primary override untouched; turns stop failing over to it.',
  })
  @ApiResponse({ status: 204, description: 'Deleted (or already absent).' })
  async removeFallback(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {
    await this.access.requirePermanentDm(user, id);
    await this.configs.deleteCampaignFallback(id, user);
  }

  @Delete('key')
  @ApiOperation({
    summary: 'Clear the stored campaign API key',
    description:
      'DM only. Needs a DM with their own seat; a guest DM grant is not enough. Clears only this override\'s encrypted key and masked last-four indicator. Provider, model, base URL, ' +
      'and parameters are retained; the override may fall back to the server credential. Audited without key material.',
  })
  @ApiResponse({ status: 200, description: 'The retained override with updated non-secret credential source/readiness.' })
  @ApiResponse({ status: 404, description: 'No campaign provider override exists.' })
  async clearKey(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {
    await this.access.requirePermanentDm(user, id);
    return this.configs.clearCampaignKey(id, user);
  }

  @Delete()
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete the per-campaign AI provider override', description: 'DM only. Needs a DM with their own seat; a guest DM grant is not enough. Reverts to the server default.' })
  @ApiResponse({ status: 204, description: 'Deleted (or already absent).' })
  async remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {
    await this.access.requirePermanentDm(user, id);
    await this.configs.deleteCampaign(id, user);
  }

  @Post('test')
  @Throttle({ ai: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary: 'Test a campaign AI provider draft',
    description:
      'DM only. Tests the submitted provider/model/base URL and optional write-only key without saving them. A blank ' +
      'or omitted key reuses this campaign override\'s stored key when present. Otherwise it may inherit the server ' +
      'credential together with the server-owned provider/base URL (never a campaign-controlled destination). Returns ' +
      'only non-secret target/scope/credential-source metadata and the redacted result. With only a guest DM grant, ' +
      'just the provider that is set up can be tested: its type, model and address, and no key of your own.',
  })
  @ApiBody({ schema: AI_PROVIDER_TEST_REQUEST_OPENAPI_SCHEMA })
  @ApiResponse({ status: 201, description: 'The non-persisting connection test result.', type: AiProviderTestResultDto })
  async test(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: AiProviderTestRequestDto,
    @CurrentUser() user: RequestUser,
  ) {
    await this.access.requireRole(user, id, 'dm', { allowArchived: true });
    if (!(await this.configs.isCampaignProvider(id, body))) {
      await this.access.requirePermanentDm(user, id, { allowArchived: true });
    }
    return this.configs.testConnection(id, body);
  }

  @Post('models')
  @Throttle({ ai: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary: 'Fetch available models from the effective or draft AI provider',
    description:
      'DM only. Needs a DM with their own seat; a guest DM grant is not enough. Queries the provider\'s model list. Accepts an optional draft body so models can be discovered before saving.',
  })
  @ApiBody({ schema: AI_PROVIDER_TEST_REQUEST_OPENAPI_SCHEMA })
  @ApiResponse({ status: 201, description: 'Available model IDs.', type: Object })
  async models(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: AiProviderTestRequestDto,
    @CurrentUser() user: RequestUser,
  ) {
    await this.access.requirePermanentDm(user, id, { allowArchived: true });
    const models = await this.configs.fetchAvailableModels(id, body);
    return { models };
  }
}
