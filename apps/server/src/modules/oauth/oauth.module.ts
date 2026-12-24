import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { OAuthService } from './oauth.service';
import { OAuthController, OAuthMetadataController } from './oauth.controller';

/**
 * MCP OAuth (issue #37): Campfire as a minimal OAuth 2.1 authorization server so
 * /mcp can be added as a Claude connector. OAuthService is exported because the
 * global SessionAuthGuard consumes it to resolve `Bearer cf_mcp_...` access
 * tokens alongside the existing PAT path.
 *
 * Imports AuthModule to reuse Campfire login for the authorize/consent step.
 */
@Module({
  imports: [AuthModule],
  controllers: [OAuthMetadataController, OAuthController],
  providers: [OAuthService],
  exports: [OAuthService],
})
export class OAuthModule {}
