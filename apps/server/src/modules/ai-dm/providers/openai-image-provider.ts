/**
 * OpenAI-compatible IMAGE adapter (issue #410). One adapter covers OpenAI Images, Azure
 * OpenAI, and any endpoint that speaks the `/images/generations` shape, via a configurable
 * `baseUrl` + `model`. Thin fetch-based client (no vendor SDK); the `fetch` impl is
 * injectable so tests run against recorded fixtures — never the live network.
 *
 * All OpenAI wire types stay INSIDE this file: the class only accepts/returns the
 * vendor-neutral `AiImageProvider` types.
 *
 * Issue #2217 — current (as of writing) OpenAI Images API behavior, confirmed against
 * https://developers.openai.com/api/reference/resources/images/methods/generate and
 * https://developers.openai.com/api/docs/deprecations :
 *   - `gpt-image-1` and `dall-e-2`/`dall-e-3` are RETIRED. The current GPT-Image model family
 *     is `gpt-image-2.5-flare` / `gpt-image-2.5-sunburst` (and the newer `2.6-*` pair); OpenAI's
 *     own guidance is to default to the faster `flare` variant and move to `sunburst` only if
 *     quality demands it, which is what {@link DEFAULT_OPENAI_IMAGE_MODEL} does here.
 *   - `response_format` is a LEGACY parameter for the retired DALL-E models — it is rejected
 *     with `400 Unknown parameter: 'response_format'` by every current GPT-Image model, which
 *     always return base64 regardless. This adapter sends it only when the model name still
 *     looks like a `dall-e-*` id (e.g. an Azure/gateway deployment that has not migrated).
 *   - `size` must be one of a fixed enum for most models (`"auto"`, `"1024x1024"`,
 *     `"1536x1024"`, `"1024x1536"`, `"1792x1024"`, `"1024x1792"`, `"512x512"`, `"256x256"`).
 *     An arbitrary `WIDTHxHEIGHT` (e.g. from a caller-chosen portrait size) is snapped to the
 *     closest of these rather than sent verbatim, which would 400 on most models.
 *   - The response's own `size` (and `model`) fields are the SOURCE OF TRUTH for what was
 *     actually rendered — they are echoed back into the result rather than assuming the
 *     provider honored the request exactly, so stored provenance/metadata stays honest.
 */

import type {
  AiImageProvider,
  AiImageRequest,
  AiImageResult,
  AiImageOptions,
  AiGeneratedImage,
} from './image-provider';
import { AiProviderError } from './errors';
import {
  type FetchLike,
  type RetryConfig,
  DEFAULT_RETRY,
  DEFAULT_TIMEOUT_MS,
  postAndReadJson,
} from './http';

export interface OpenAiImageProviderOptions {
  apiKey: string;
  /** Defaults to the public OpenAI endpoint; override for Azure or a compatible gateway. */
  baseUrl?: string;
  /**
   * Default image model (e.g. 'gpt-image-2.5-flare'); per-request `model` overrides it.
   * Callers should pass {@link DEFAULT_OPENAI_IMAGE_MODEL} rather than a chat/completion
   * model id — see the module-level comment for why (issue #2217).
   */
  model: string;
  timeoutMs?: number;
  retry?: RetryConfig;
  /** Injected for tests; defaults to the global fetch. */
  fetchImpl?: FetchLike;
  /** Extra headers (e.g. Azure api-key). */
  headers?: Record<string, string>;
  /** Short provider name surfaced in results/audit. */
  name?: string;
}

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

/**
 * The sensible default image model for the official OpenAI endpoint (issue #2217).
 * `gpt-image-1` and the `dall-e-*` family are retired; this is OpenAI's current
 * general-purpose, speed-optimized GPT-Image model (OpenAI's own guidance: start with
 * `flare`, move to `sunburst` only if quality requires it). Used ONLY when neither a
 * per-request `imageModel` nor an explicit provider `model` override is given — never
 * derived from a campaign's chat model.
 */
export const DEFAULT_OPENAI_IMAGE_MODEL = 'gpt-image-2.5-flare';

/** Fixed `size` values most OpenAI image models accept (issue #2217) — see module comment. */
const SUPPORTED_IMAGE_SIZES: ReadonlyArray<{ width: number; height: number; label: string }> = [
  { width: 1024, height: 1024, label: '1024x1024' },
  { width: 1536, height: 1024, label: '1536x1024' },
  { width: 1024, height: 1536, label: '1024x1536' },
  { width: 1792, height: 1024, label: '1792x1024' },
  { width: 1024, height: 1792, label: '1024x1792' },
  { width: 512, height: 512, label: '512x512' },
  { width: 256, height: 256, label: '256x256' },
];

/** Treat aspect-ratio differences within this log-distance as equal (floating-point tie). */
const RATIO_TIE_EPSILON = 1e-9;

/**
 * Map an arbitrary requested width/height to the closest size the provider actually accepts
 * (issue #2217) — sending e.g. `"800x600"` verbatim 400s on most models. Aspect-ratio match is
 * the PRIMARY criterion (a wrong orientation distorts the image far more than a size that's
 * merely larger or smaller than asked), with total area as a tie-breaker only — chiefly among
 * the three square sizes (1024/512/256), which always tie on ratio with each other.
 */
function nearestSupportedSize(width: number, height: number): string {
  const targetLogRatio = Math.log(width / height);
  const targetArea = width * height;
  let best = SUPPORTED_IMAGE_SIZES[0];
  let bestRatioDiff = Infinity;
  let bestAreaDiff = Infinity;
  for (const candidate of SUPPORTED_IMAGE_SIZES) {
    const ratioDiff = Math.abs(Math.log(candidate.width / candidate.height) - targetLogRatio);
    const areaDiff = Math.abs(candidate.width * candidate.height - targetArea);
    const strictlyBetterRatio = ratioDiff < bestRatioDiff - RATIO_TIE_EPSILON;
    const tiedRatioButSmallerArea = Math.abs(ratioDiff - bestRatioDiff) <= RATIO_TIE_EPSILON && areaDiff < bestAreaDiff;
    if (strictlyBetterRatio || tiedRatioButSmallerArea) {
      best = candidate;
      bestRatioDiff = ratioDiff;
      bestAreaDiff = areaDiff;
    }
  }
  return best.label;
}

/** Parse a `"WIDTHxHEIGHT"` size label the provider echoes back; null for `"auto"`/missing/unparsable. */
function parseSizeLabel(size: string | null | undefined): { width: number; height: number } | null {
  if (!size) return null;
  const match = /^(\d+)x(\d+)$/.exec(size);
  if (!match) return null;
  return { width: Number(match[1]), height: Number(match[2]) };
}

export class OpenAiImageProvider implements AiImageProvider {
  readonly providerType = 'openai';
  readonly name: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly retry: RetryConfig;

  constructor(private readonly opts: OpenAiImageProviderOptions) {
    this.name = opts.name ?? 'openai-image';
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? ((globalThis as { fetch?: FetchLike }).fetch as FetchLike);
    if (!this.fetchImpl) {
      throw new AiProviderError('transport', 'openai-image: no fetch implementation available', { provider: this.name });
    }
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retry = opts.retry ?? DEFAULT_RETRY;
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private authHeaders(): Record<string, string> {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${this.opts.apiKey}`,
      ...this.opts.headers,
    };
  }

  async generateImage(req: AiImageRequest, opts?: AiImageOptions): Promise<AiImageResult> {
    const model = req.model || this.opts.model;
    const body: Record<string, unknown> = {
      model,
      prompt: req.prompt,
      n: Math.max(1, req.n),
      size: nearestSupportedSize(req.width, req.height),
    };
    // `response_format` is rejected (`400 Unknown parameter`) by every current GPT-Image model,
    // which always return base64. Only the retired DALL-E family understood it, so send it
    // solely when the model id still looks like one of those (e.g. an un-migrated Azure
    // deployment) — issue #2217.
    if (/^dall-e-/i.test(model)) {
      body.response_format = 'b64_json';
    }
    const json = await postAndReadJson<OpenAiImageResponse>(this.fetchImpl, this.url('/images/generations'), this.authHeaders(), body, {
      provider: this.name,
      timeoutMs: opts?.timeoutMs ?? this.timeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });
    return this.parse(json, req, model);
  }

  private parse(json: OpenAiImageResponse, req: AiImageRequest, requestedModel: string): AiImageResult {
    // The provider's OWN `size` is the source of truth for what it actually rendered (issue
    // #2217) — a caller-requested size was snapped to the nearest supported value and the
    // provider may itself substitute "auto", so trusting the request blindly here would store
    // false dimensions on the attachment/provenance.
    const actualDims = parseSizeLabel(json.size) ?? { width: req.width, height: req.height };
    const images: AiGeneratedImage[] = (json.data ?? [])
      .map((d) => d.b64_json)
      .filter((b): b is string => typeof b === 'string' && b.length > 0)
      .map((b64) => ({ bytes: Buffer.from(b64, 'base64'), mime: 'image/png', width: actualDims.width, height: actualDims.height }));
    if (images.length === 0) {
      throw new AiProviderError('invalid_request', `${this.name}: provider returned no image data`, { provider: this.name });
    }
    return {
      images,
      usage: {
        imageCount: images.length,
        tokensUsed: json.usage?.total_tokens ?? 0,
      },
      // Echo the model the provider itself reports when it does; fall back to what we asked for.
      model: json.model ?? requestedModel,
    };
  }
}

// ---------- OpenAI image wire types (private to this adapter) ----------

interface OpenAiImageResponse {
  data?: Array<{ b64_json?: string; url?: string }>;
  usage?: { total_tokens?: number };
  /** The actual model that served the request — echoed back by current GPT-Image models. */
  model?: string;
  /** The actual rendered size (e.g. `"1024x1024"`), which may differ from the request. */
  size?: string;
}
