import { Injectable, Logger } from '@nestjs/common';
import { AiProviderConfigService } from '../ai-provider-config/ai-provider-config.service';
import { createAiProvider, type AiProviderConfig } from '../ai-dm/providers';
import type { AiProvider } from '../ai-dm/providers/ai-provider';

/**
 * DI seam that hands the driver runtime (#312) a live, streaming `AiProvider`
 * (#309) for a campaign. This is the single wire that joins the three AI
 * foundations end-to-end:
 *
 *   resolveEffectiveConfig(campaignId)   (#310, decrypts the stored key in-process)
 *        → createAiProvider(config)      (#309, vendor-neutral factory)
 *        → provider.stream(...)          (#309, token-by-token + tool calls)
 *
 * It is a separate token from the legacy `AI_DM_PROVIDER` (text-in/text-out) seam
 * because the driver needs the STREAMING + structured-tool-call shape that the old
 * bridge deliberately flattens. Tests override this token with a resolver that
 * returns the deterministic MockAiProvider so the whole loop runs offline (#318).
 */
export const AI_PROVIDER_RESOLVER = Symbol('AI_PROVIDER_RESOLVER');

export interface AiProviderResolver {
  /** The provider for this campaign, or null when no provider is configured (server or campaign scope). */
  resolve(campaignId: number): Promise<AiProvider | null>;
  /**
   * Resolve the provider AND the executable model for a turn, revalidating the model
   * against the server admin's allowlist at EXECUTION time (issue #564). The returned
   * `model` is what the caller MUST send to the provider — it derives ONLY from the
   * effective provider config, never from the legacy `seat.model`. Throws
   * `BadRequestException` when the resolved model is not on the (non-empty) allowlist.
   * Returns `null` when no provider is configured.
   *
   * OPTIONAL: the production {@link ConfigAiProviderResolver} implements this, but the
   * offline eval/test harness resolvers do not (no provider is ever executed there).
   * Callers that need execution resolution must go through {@link resolveProviderForExecution},
   * which presence-checks this method so a harness resolver without it is handled cleanly.
   */
  resolveForExecution?(campaignId: number): Promise<ResolvedExecution | null>;
  /**
   * Resolve the OPTIONAL fallback provider for a campaign (issue #1052), or null when none is
   * configured. Same execution-time policy as {@link resolveForExecution} — the fallback is a
   * provider that will serve real turns, so it goes through the same base-URL host check and
   * the same admin model allowlist.
   *
   * OPTIONAL for the same reason `resolveForExecution` is: the offline eval harness binds a
   * bare `{ resolve }` shim. A resolver without this method simply has no fallback, which is
   * the correct default — failover is opt-in.
   */
  resolveFallbackForExecution?(campaignId: number): Promise<ResolvedExecution | null>;
}

/**
 * Default resolver: pull the effective (decrypted) provider config for the campaign
 * from #310's store and build the provider through #309's factory. Never caches the
 * decrypted key — resolveEffectiveConfig materializes it per call and it lives only
 * as long as the returned provider instance.
 */
@Injectable()
export class ConfigAiProviderResolver implements AiProviderResolver {
  constructor(private readonly config: AiProviderConfigService) {}

  async resolve(campaignId: number): Promise<AiProvider | null> {
    const effective = await this.config.resolveEffectiveConfig(campaignId);
    if (!effective) return null;
    return createAiProvider(effective);
  }

  async resolveForExecution(campaignId: number): Promise<ResolvedExecution | null> {
    // resolveExecutionModel is the single execution-time choke point: it revalidates the
    // resolved model against the admin allowlist (issue #564) and returns the SAME
    // decrypted config the model was validated against, so the provider we build here
    // cannot diverge from the policy decision.
    const resolved = await this.config.resolveExecutionModel(campaignId);
    if (!resolved) return null;
    return toExecution(resolved);
  }

  async resolveFallbackForExecution(
    campaignId: number,
  ): Promise<ResolvedExecution | null> {
    const resolved = await this.config.resolveFallbackExecutionModel(campaignId);
    if (!resolved) return null;
    return toExecution(resolved);
  }
}

/** What one provider call needs. `maxTokens` is the reply limit set on that provider, if any (#2232). */
export type ResolvedExecution = { provider: AiProvider; model: string; maxTokens?: number };

function toExecution({ model, config }: { model: string; config: AiProviderConfig }): ResolvedExecution {
  return { provider: createAiProvider(config), model, maxTokens: config.params?.maxTokens };
}

/**
 * Test helper: invoke whichever resolve method a (possibly test-overridden) resolver
 * exposes. Production resolvers implement `resolveForExecution`; the offline eval
 * harness binds a plain `{ resolve }` shim, so fall back to `resolve` + the mock's own
 * model label when the execution-aware method is absent (the mock already echoes a
 * deterministic model and there is no real allowlist in evals).
 */
export async function resolveProviderForExecution(
  resolver: AiProviderResolver,
  campaignId: number,
): Promise<ResolvedExecution | null> {
  if (resolver.resolveForExecution) {
    return resolver.resolveForExecution(campaignId);
  }
  const provider = await resolver.resolve(campaignId);
  if (!provider) return null;
  // Mock/test providers carry their own informational model label; real resolvers go
  // through resolveForExecution above, so this branch only runs in the offline harness.
  const model = (provider as { model?: string }).model ?? '';
  return { provider, model };
}

/**
 * Resolve the OPTIONAL fallback for a turn (issue #1052), or null when there is none.
 *
 * Best-effort by contract. A fallback that cannot be resolved — misconfigured, host now
 * blocked, model no longer on the allowlist, no usable credential — must never take down a
 * turn the PRIMARY can serve perfectly well: the fallback exists to make a bad moment better,
 * and letting its misconfiguration cause the failure it was added to prevent inverts the
 * entire feature.
 *
 * #1052 review — "UNUSABLE FALLBACK" MEANS **NO FALLBACK**, NOT "TRY IT ANYWAY", and the
 * distinction is decided here rather than left to whatever the retry loop happens to do.
 *
 * The case that forced the question: a campaign configures a KEYLESS fallback and no server
 * fallback row exists. `resolveEffectiveConfig` correctly declines to hand it the server
 * PRIMARY's credential (#373 binds a key to its own endpoint, and crossing the slots there is
 * the exfiltration #1052 was careful not to re-open), so it yields a config with no key.
 * `createAiProvider` then throws `auth` from `requireKey` — at CONSTRUCTION, before any
 * provider object exists and therefore before any socket could be opened. So the doomed extra
 * attempt some readings expect never happens: the cost is a local throw, not a round trip or a
 * timeout, and the turn behaves as though no fallback were configured. That is the right
 * outcome and it is deliberately kept: a fallback that cannot possibly serve a turn is not a
 * fallback, and scheduling an attempt against it would spend the table's time to arrive at an
 * `auth` error that says less than the primary's own failure already did.
 *
 * What was NOT right is that it happened in total silence. The old comment here claimed "the
 * underlying service already logs the rejection" — true for a blocked host or a disallowed
 * model, which `resolveFallbackExecutionModel` catches and logs, and FALSE for a missing key,
 * whose throw comes from the factory one layer further out and landed in a bare `catch {}`.
 * That is the failure mode worth caring about, because a fallback is invisible in the admin
 * health readout too: `ai-console`'s `testAll` probes `role = 'primary'` only, so a broken
 * fallback shows up in no operator-facing surface at all. A misconfiguration that is both
 * inert and undiscoverable is the one shape nobody ever fixes, so it is logged here.
 */
export async function resolveFallbackForExecution(
  resolver: AiProviderResolver,
  campaignId: number,
): Promise<ResolvedExecution | null> {
  if (!resolver.resolveFallbackForExecution) return null;
  try {
    return await resolver.resolveFallbackForExecution(campaignId);
  } catch (err) {
    // WARN, not debug: this is always a configuration mistake — someone deliberately
    // configured a fallback and it cannot serve a turn. Never interpolate the config itself,
    // only the provider's own message; the whole point of this table is that credentials do
    // not reach logs.
    new Logger('AiProviderResolver').warn(
      `Fallback AI provider for campaign ${campaignId} could not be built, treating the turn as having NO fallback: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}
