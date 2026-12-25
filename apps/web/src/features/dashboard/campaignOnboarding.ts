import type { AiDmSeat, CampaignSummary } from '@campfire/schema';
import { aiRunsGame as seatRunsGame } from '../ai-dm/aiRunsGame';

export type CampaignOnboardingStepId = 'invite' | 'party' | 'play';

export interface CampaignOnboardingContext {
  campaignId: number;
  /** Total campaign members, including the DM. */
  memberCount: number;
  /** The DM said that nobody else will be invited. */
  soloMode?: boolean;
  /** `undefined` when it could not be read. */
  aiSeat?: Pick<AiDmSeat, 'enabled' | 'mode'>;
}

export interface CampaignOnboardingStep {
  id: CampaignOnboardingStepId;
  done: boolean;
  href: string;
  titleKey: string;
  bodyKey: string;
  bodyParams?: { name: string };
  actionKey: string;
}

export interface CampaignOnboardingPlan {
  steps: CampaignOnboardingStep[];
  nextStep: CampaignOnboardingStep | null;
  doneCount: number;
  totalCount: number;
  complete: boolean;
  offerAiSetup: boolean;
  offerSampleFight: boolean;
}

type SummaryInput = Pick<CampaignSummary, 'party' | 'encounters' | 'sessions'>;

/** The DM's setup steps (#2301), derived from what the campaign already contains. */
export function deriveCampaignOnboarding(
  summary: SummaryInput,
  { campaignId, memberCount, soloMode = false, aiSeat }: CampaignOnboardingContext,
): CampaignOnboardingPlan {
  const base = `/c/${campaignId}`;
  // The web form creates every character as a draft, so a draft counts as added.
  const hasCharacter = summary.party.some(({ status }) => status !== 'dead' && status !== 'retired');
  const draft = summary.party.find(({ status }) => status === 'draft');
  const aiRunsGame = seatRunsGame(aiSeat);

  const steps: CampaignOnboardingStep[] = [
    {
      id: 'party',
      done: hasCharacter,
      titleKey: 'campaignOnboarding.steps.party.title',
      ...(draft
        ? {
            href: `${base}/characters/${draft.id}`,
            bodyKey: 'campaignOnboarding.steps.party.draftBody',
            bodyParams: { name: draft.name },
            actionKey: 'campaignOnboarding.steps.party.draftAction',
          }
        : {
            href: `${base}/party?action=new`,
            bodyKey: 'campaignOnboarding.steps.party.body',
            actionKey: 'campaignOnboarding.steps.party.action',
          }),
    },
    {
      id: 'play',
      // A game without a fight, for example one the AI runs, still leaves a session.
      done: summary.encounters.length > 0 || summary.sessions.length > 0,
      titleKey: 'campaignOnboarding.steps.play.title',
      href: aiRunsGame ? `${base}/table` : `${base}/encounters?action=new`,
      bodyKey: aiRunsGame ? 'campaignOnboarding.steps.play.aiBody' : 'campaignOnboarding.steps.play.body',
      actionKey: aiRunsGame ? 'campaignOnboarding.steps.play.aiAction' : 'campaignOnboarding.steps.play.action',
    },
  ];
  if (!soloMode) {
    steps.unshift({
      id: 'invite',
      done: memberCount > 1,
      titleKey: 'campaignOnboarding.steps.invite.title',
      href: `${base}/members#invite`,
      bodyKey: 'campaignOnboarding.steps.invite.body',
      actionKey: 'campaignOnboarding.steps.invite.action',
    });
  }

  const nextStep = steps.find((step) => !step.done) ?? null;
  return {
    steps,
    nextStep,
    doneCount: steps.filter((step) => step.done).length,
    totalCount: steps.length,
    complete: nextStep === null,
    // A new campaign can inherit a mode from the server's defaults and still be switched off.
    offerAiSetup: aiSeat !== undefined && (!aiSeat.enabled || aiSeat.mode === 'off'),
    offerSampleFight: summary.encounters.length === 0,
  };
}
