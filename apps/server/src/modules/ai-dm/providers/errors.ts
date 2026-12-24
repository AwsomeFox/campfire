/**
 * Typed provider errors (#309 resilience). Every adapter maps vendor HTTP failures and
 * transport faults onto ONE `AiProviderError` taxonomy so the driver runtime (#312) can
 * branch on `kind` — e.g. feed `rate_limit`/`context_length` into the stuck-ladder,
 * surface `auth` to the operator, retry `transport`/`server`/`timeout`. No vendor error
 * type escapes an adapter.
 */

export type AiErrorKind =
  /** Bad/missing/expired credentials (401/403). Not retryable — needs operator action. */
  | 'auth'
  /** Rate limited / quota (429). Retryable with backoff (honours Retry-After when present). */
  | 'rate_limit'
  /** Prompt + max_tokens exceed the model's context window. Not retryable as-is. */
  | 'context_length'
  /** Provider refused on safety grounds (content filter / stop_reason). Not retryable. */
  | 'content_filter'
  /** Network/connection fault, no HTTP response. Retryable. */
  | 'transport'
  /** Per-request timeout / abort elapsed. Retryable. */
  | 'timeout'
  /** Malformed request the provider rejected (400/422 that isn't context length). Not retryable. */
  | 'invalid_request'
  /** Provider-side 5xx. Retryable. */
  | 'server'
  /**
   * Issue #1602: the HTTP exchange completed but the body is not the JSON the adapter
   * asked for — an HTML error page injected by a proxy, an empty 200, a payload the
   * upstream truncated at the application layer. Deliberately NOT retryable: the same
   * bytes will parse identically on every attempt, so a retry loop here would spend the
   * table's whole token budget re-requesting garbage. Distinct from `transport` (the
   * body never finished arriving — genuinely worth another attempt) and from `unknown`
   * (which means "we did not classify this"; this case we did).
   */
  | 'invalid_response'
  /** Anything unclassified. Not retryable by default. */
  | 'unknown';

export interface AiProviderErrorOptions {
  /** Whether a bounded retry with backoff is worth attempting. */
  retryable?: boolean;
  /** HTTP status, when the failure had a response. */
  status?: number;
  /** Provider name for context in logs/audit. */
  provider?: string;
  /** Seconds to wait before retrying, parsed from a Retry-After header when present. */
  retryAfterMs?: number;
  /** Underlying error/cause. */
  cause?: unknown;
  /** Raw un-sanitized response body for server-side logging. */
  rawBody?: string;
  /** A small, closed, SAFE reason bucket (issue #2215) — see {@link AiFailureReason}. */
  reason?: AiFailureReason;
}

export class AiProviderError extends Error {
  readonly kind: AiErrorKind;
  readonly retryable: boolean;
  readonly status?: number;
  readonly provider?: string;
  readonly retryAfterMs?: number;
  readonly rawBody?: string;
  readonly reason?: AiFailureReason;

  constructor(kind: AiErrorKind, message: string, opts: AiProviderErrorOptions = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'AiProviderError';
    this.kind = kind;
    this.retryable = opts.retryable ?? DEFAULT_RETRYABLE.has(kind);
    this.status = opts.status;
    this.provider = opts.provider;
    this.retryAfterMs = opts.retryAfterMs;
    this.rawBody = opts.rawBody;
    this.reason = opts.reason;
  }
}

const DEFAULT_RETRYABLE = new Set<AiErrorKind>(['rate_limit', 'transport', 'timeout', 'server']);

/**
 * Classify an HTTP status (and optionally the vendor error body) into an `AiErrorKind`.
 * `bodyText` lets us disambiguate a 400 that is really a context-length overflow
 * (both OpenAI and Anthropic report it with a 400 + a recognizable message).
 */
export function classifyHttpStatus(status: number, bodyText = ''): AiErrorKind {
  const lower = bodyText.toLowerCase();
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 400 || status === 422) {
    if (lower.includes('context length') || lower.includes('context_length') || lower.includes('maximum context') || lower.includes('too many tokens') || lower.includes('prompt is too long')) {
      return 'context_length';
    }
    if (lower.includes('content filter') || lower.includes('content_filter') || lower.includes('content management policy')) {
      return 'content_filter';
    }
    return 'invalid_request';
  }
  if (status >= 500) return 'server';
  return 'unknown';
}

/** Parse a Retry-After header (seconds or HTTP-date) into milliseconds, if usable. */
export function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

/**
 * Issue #2215: a small, CLOSED set of specific-but-safe reasons for a provider HTTP failure.
 * Distinct from `AiErrorKind` — `kind` drives retry policy; `reason` is additive, human-facing
 * context parsed from a known vendor error shape. Every value here has exactly one fixed,
 * Campfire-authored sentence (see {@link REASON_DETAIL}); nothing provider-supplied is ever
 * surfaced through it, so it stays safe for a custom `baseUrl` that can return anything.
 */
export type AiFailureReason = 'out_of_credits' | 'account_restricted' | 'rate_limited' | 'model_unavailable';

interface ReasonDetail {
  /** Fixed, Campfire-authored sentence — never provider-supplied text. */
  sentence: string;
  /** Overrides the kind-default retryability for this specific, recognized failure. */
  retryable: boolean;
}

const REASON_DETAIL: Record<AiFailureReason, ReasonDetail> = {
  out_of_credits: {
    sentence: 'The provider account has no remaining credits or quota for this API key.',
    retryable: false, // Adding credits is the only fix — retrying cannot help (#2215).
  },
  account_restricted: {
    sentence: 'The provider account or project has reached a configured spend or usage limit.',
    retryable: false,
  },
  model_unavailable: {
    sentence: 'The requested model is not available to this API key.',
    retryable: false,
  },
  rate_limited: {
    sentence: 'The provider is rate-limiting this API key; this is usually temporary.',
    retryable: true,
  },
};

/**
 * Parse a KNOWN, DOCUMENTED structured error shape — OpenAI, Anthropic, and Gemini, checked
 * against each vendor's current error-code docs as of 2026-12 (issue #2215) — into one of the
 * reasons above. Returns `undefined` for anything that doesn't match one of these shapes,
 * including a custom `baseUrl`'s own JSON: this function only ever returns a FIXED sentence
 * from {@link REASON_DETAIL}, never a provider-supplied string, so an unrecognized body is
 * simply left with the generic `AI provider returned HTTP <status> <text>` message rather than
 * guessed at.
 *
 * Shapes recognized (field VALUES are read only to pick a bucket; values are never echoed):
 *  - OpenAI: `{ error: { type, code, message } }` — `code: 'insufficient_quota'` /
 *    `'credit_balance_exhausted'` (out_of_credits); `'organization_spend_limit_exceeded'` /
 *    `'project_spend_limit_exceeded'` / `'api_key_spend_limit_exceeded'` /
 *    `'organization_usage_limit_exceeded'` (account_restricted); `'model_not_found'`
 *    (model_unavailable); `'rate_limit_exceeded'` / `'slow_down'` (rate_limited).
 *  - Anthropic: `{ type: 'error', error: { type, message, details: { error_code } } }` —
 *    `details.error_code === 'enforced_spend_limit_reached'` (account_restricted);
 *    `type === 'rate_limit_error'` otherwise (rate_limited); the low-balance case is reported
 *    as a 400 `invalid_request_error` whose message states the balance is too low
 *    (out_of_credits).
 *  - Gemini: `{ error: { code, message, status } }` — `status === 'RESOURCE_EXHAUSTED'`, split
 *    into out_of_credits (message references billing/plan) vs rate_limited (anything else).
 */
export function describeProviderFailure(status: number, bodyText: string): { reason: AiFailureReason; sentence: string; retryable: boolean } | undefined {
  if (!bodyText) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const root = parsed as Record<string, unknown>;
  const errorObj = isRecord(root.error) ? root.error : undefined;
  if (!errorObj) return undefined;

  const reason = classifyOpenAiLike(status, errorObj) ?? classifyGemini(errorObj);
  if (!reason) return undefined;
  return { reason, ...REASON_DETAIL[reason] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The HTTP status each vendor pairs with these error names. A failure inside a stream has the
 * name but not the status, which is what the classification above goes by (#2231).
 */
const STATUS_BY_ERROR_NAME: Record<string, number> = {
  invalid_request_error: 400,
  invalid_prompt: 400,
  context_length_exceeded: 400,
  authentication_error: 401,
  invalid_api_key: 401,
  permission_error: 403,
  not_found_error: 404,
  model_not_found: 404,
  rate_limit_error: 429,
  rate_limit_exceeded: 429,
  slow_down: 429,
  api_error: 500,
  server_error: 500,
  internal_server_error: 500,
  overloaded_error: 503,
  server_is_overloaded: 503,
  service_unavailable_error: 503,
  timeout_error: 504,
};

/**
 * Did the provider stop the reply for policy reasons? However it says so, such a reply is withheld
 * like one that finished as `content_filter`, never narrated or asked for again (#598, #2231).
 */
export function isSafetyStop(error: unknown): boolean {
  return describeReplyFailure(error).kind === 'content_filter';
}

/**
 * Classify an error object a provider put inside a reply it had already answered 200 (#2231), into
 * the same kinds, reasons and fixed sentences as an HTTP failure. The provider's text is only read.
 */
export function describeReplyFailure(error: unknown): { kind: AiErrorKind; message: string; status?: number; reason?: AiFailureReason; retryable?: boolean } {
  const fields = isRecord(error) ? error : {};
  const names = [fields.code, fields.type].filter((n): n is string => typeof n === 'string');
  // Some gateways send the status itself, as a number or as text.
  const known =
    (typeof fields.code === 'number' || typeof fields.code === 'string') && /^[45]\d\d$/.test(String(fields.code))
      ? Number(fields.code)
      : names.map((n) => STATUS_BY_ERROR_NAME[n]).find((s) => s !== undefined);
  const body = JSON.stringify({ error: fields });
  const failure = describeProviderFailure(known ?? 0, body);
  // The recognised reasons without a status of their own are all about credit and limits.
  const status = known ?? (failure ? 429 : undefined);
  // A policy code wins over the general `invalid_request_error` it may come with.
  const kind = names.some((n) => /content_filter|_policy/.test(n)) ? 'content_filter' : status ? classifyHttpStatus(status, body) : 'unknown';
  const detail = failure ? ` — ${failure.sentence}` : status ? `: ${getHttpStatusText(status)}` : '';
  return {
    kind,
    message: `AI provider reported an error in its reply${detail}`,
    status,
    reason: failure?.reason,
    ...(failure ? { retryable: failure.retryable } : {}),
  };
}

/** OpenAI's `error.code`/`error.type` shape, plus Anthropic's `error.type`/`error.details`. */
function classifyOpenAiLike(status: number, errorObj: Record<string, unknown>): AiFailureReason | undefined {
  const code = typeof errorObj.code === 'string' ? errorObj.code : undefined;
  const type = typeof errorObj.type === 'string' ? errorObj.type : undefined;
  const details = isRecord(errorObj.details) ? errorObj.details : undefined;
  const errorCode = typeof details?.error_code === 'string' ? details.error_code : undefined;
  const message = typeof errorObj.message === 'string' ? errorObj.message.toLowerCase() : '';

  if (code === 'insufficient_quota' || code === 'credit_balance_exhausted' || type === 'insufficient_quota') {
    return 'out_of_credits';
  }
  if (
    code === 'organization_spend_limit_exceeded' ||
    code === 'project_spend_limit_exceeded' ||
    code === 'api_key_spend_limit_exceeded' ||
    code === 'organization_usage_limit_exceeded' ||
    errorCode === 'enforced_spend_limit_reached'
  ) {
    return 'account_restricted';
  }
  if (code === 'model_not_found') return 'model_unavailable';
  // Anthropic's low-balance case: a 400 invalid_request_error with a specific, documented message.
  if (status === 400 && type === 'invalid_request_error' && message.includes('credit balance is too low')) {
    return 'out_of_credits';
  }
  if (status === 429 && (code === 'rate_limit_exceeded' || code === 'slow_down' || type === 'rate_limit_error')) {
    return 'rate_limited';
  }
  return undefined;
}

/** Gemini's `{ error: { code, message, status } }` shape — `status` is a gRPC-style string. */
function classifyGemini(errorObj: Record<string, unknown>): AiFailureReason | undefined {
  const gStatus = typeof errorObj.status === 'string' ? errorObj.status : undefined;
  if (gStatus !== 'RESOURCE_EXHAUSTED') return undefined;
  const message = typeof errorObj.message === 'string' ? errorObj.message.toLowerCase() : '';
  if (message.includes('plan and billing') || message.includes('exceeded your current quota')) {
    return 'out_of_credits';
  }
  return 'rate_limited';
}

/** Map HTTP status code to standard human-readable description for sanitized client error messages. */
export function getHttpStatusText(status: number): string {
  switch (status) {
    case 400: return 'bad request';
    case 401: return 'unauthorized';
    case 403: return 'forbidden';
    case 404: return 'not found';
    case 408: return 'request timeout';
    case 422: return 'unprocessable entity';
    case 429: return 'too many requests';
    case 500: return 'internal server error';
    case 502: return 'bad gateway';
    case 503: return 'service unavailable';
    case 504: return 'gateway timeout';
    default:
      if (status >= 400 && status < 500) return 'client error';
      if (status >= 500) return 'server error';
      return 'error';
  }
}
