import { Injectable } from '@nestjs/common';
import { Observable } from 'rxjs';
import type { CampaignEventInput, CampaignEvent } from '@campfire/schema';
import { CampaignEventsService, type CampaignEventAudience } from '../events/campaign-events.service';

/**
 * Pushes AI-DM narration events to the shared campaign stream (Issue #880).
 */
@Injectable()
export class AiDmStreamService {
  constructor(private readonly events: CampaignEventsService) {}

  /** `dmOnly`: for DMs alone, and never sent to anybody else (#2452). */
  emit(event: CampaignEventInput, dmOnly = false): void {
    this.events.emitForAudience(event, dmOnly ? (viewer) => viewer.role === 'dm' : undefined);
  }

  streamFor(campaignId: number, viewer?: CampaignEventAudience): Observable<CampaignEvent> {
    return this.events.streamFor(campaignId, viewer);
  }
}

