import { Controller, Get, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import { ServerRoles } from '../../common/decorators/server-roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { RequestUser } from '../../common/user.types';
import { parsePageParams } from '../../common/pagination';
import { AuditService } from './audit.service';
import { AUDIT_DEFAULT_LIMIT, AUDIT_MAX_LIMIT } from './audit.controller';

/**
 * #23: server-wide admin audit trail. Lists audit rows not tied to any campaign
 * (campaign_id IS NULL) — account create/disable/delete, settings changes,
 * rule-pack installs, admin token mints. Server-admin only (@ServerRoles gates
 * via ServerRolesGuard + hasServerAdminPower, so a scope-capped PAT can't read it).
 */
@ApiTags('audit')
@Controller('admin/audit')
@ServerRoles('admin')
export class ServerAuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  @ApiOperation({
    summary: 'List recent server-admin audit entries',
    description: 'Server-admin only. Server-wide actions (campaign_id null), most-recent-first. Defaults to 100 entries; page with `?limit` (max 500) and `?offset`.',
  })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Max entries to return (default 100, max 500).' })
  @ApiQuery({ name: 'offset', required: false, type: Number, description: 'Entries to skip, for paging older history (default 0).' })
  @ApiQuery({
    name: 'requestId',
    required: false,
    type: String,
    description:
      'When set, search ALL audit rows (any campaign) stamped with this correlation id instead of the server-admin-only slice (issue #684).',
  })
  @ApiResponse({ status: 200, description: 'Server-admin audit entries, most-recent-first.' })
  async list(
    @CurrentUser() user: RequestUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('requestId') requestId?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    if (res) await this.audit.setRetentionHeaders(res);
    const page = parsePageParams({ limit, offset }, AUDIT_MAX_LIMIT);
    return this.audit.listServerAdmin(page.limit ?? AUDIT_DEFAULT_LIMIT, page.offset ?? 0, requestId, user.id);
  }
}
