import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Param, ParseIntPipe, Post } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiCookieAuth } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { NoConnectedApps, WriteModeExempt } from '../../common/decorators/proposable.decorator';
import type { RequestUser } from '../../common/user.types';
import { TokensService } from './tokens.service';
import { ApiTokenCreateDto } from './tokens.dto';

/** dev:* header users have no real users.id row and can't own tokens. */
function requireRealUserId(user: RequestUser): number {
  if (user.id.startsWith('dev:')) {
    throw new ForbiddenException('API tokens are not available for dev-auth users');
  }
  return Number(user.id);
}

@ApiTags('tokens')
@ApiCookieAuth('campfire_session')
@ApiBearerAuth('bearer')
// Self-service token management is exempt from WriteModeGuard's propose/none
// tightening (issue #158): minting is escalation-safe (children are capped to the
// caller's writeScope), so even a read-only token may only ever spawn an equally
// restricted child. Read scope still applies as normal.
@WriteModeExempt()
@NoConnectedApps()
@Controller('tokens')
export class TokensController {
  constructor(private readonly tokens: TokensService) {}

  @Get()
  @ApiOperation({ summary: 'List own tokens', description: "Lists the caller's own personal access tokens (metadata only — raw token values are never retrievable after creation)." })
  @ApiResponse({ status: 200, description: 'Own tokens.' })
  list(@CurrentUser() user: RequestUser) {
    return this.tokens.listOwn(requireRealUserId(user));
  }

  @Post()
  @ApiOperation({ summary: 'Create a personal access token', description: "Self-service PAT minting. scope caps the effective role (min(scope, real membership role)); campaignId optionally binds the token to a single campaign the caller has real access to (403 otherwise). When the caller is itself authenticated via a PAT, the new token is additionally capped to that calling token: scope is silently downgraded to min(requested, calling token's scope), and a campaign-bound calling token can only mint tokens bound to the same campaign." })
  @ApiResponse({ status: 201, description: 'PAT created. `token` is shown once — store it now. `apiToken.scope` reflects any silent downgrade to the calling token\'s scope.' })
  @ApiResponse({ status: 403, description: 'No access to the requested campaignId (including a campaignId outside the calling token\'s own campaign binding).' })
  create(@Body() body: ApiTokenCreateDto, @CurrentUser() user: RequestUser) {
    return this.tokens.create(requireRealUserId(user), body, user);
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Revoke a token', description: 'Deletes a token immediately, invalidating it for future requests. Only the owning user may delete it.' })
  @ApiResponse({ status: 204, description: 'Revoked.' })
  @ApiResponse({ status: 404, description: "Token not found, or not owned by the caller (owner mismatch reported as 404, not 403, to avoid confirming the id's existence)." })
  async remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser): Promise<void> {
    await this.tokens.remove(requireRealUserId(user), id);
  }
}
