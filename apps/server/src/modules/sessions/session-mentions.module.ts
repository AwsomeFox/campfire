import { Module } from '@nestjs/common';
import { SessionMentionsService } from './session-mentions.service';

/**
 * Deliberately empty `imports` — see SessionMentionsService's doc comment for
 * why this must not import SessionsModule (or anything that transitively
 * reaches it) despite computing a session-shaped read.
 */
@Module({
  providers: [SessionMentionsService],
  exports: [SessionMentionsService],
})
export class SessionMentionsModule {}
