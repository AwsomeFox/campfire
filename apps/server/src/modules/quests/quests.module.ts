import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { RoleAccessModule } from '../membership/role-access.module';
import { ProposalRecordsModule } from '../proposals/proposal-records.module';
import { RevisionsModule } from '../revisions/revisions.module';
import { EncountersModule } from '../encounters/encounters.module';
import { SessionMentionsModule } from '../sessions/session-mentions.module';
import { QuestsService } from './quests.service';
import { CampaignQuestsController, QuestsController } from './quests.controller';

@Module({
  imports: [
    AuditModule,
    NotificationsModule,
    RoleAccessModule,
    ProposalRecordsModule,
    RevisionsModule,
    EncountersModule,
    SessionMentionsModule,
  ],
  controllers: [CampaignQuestsController, QuestsController],
  providers: [QuestsService],
  exports: [QuestsService],
})
export class QuestsModule {}
