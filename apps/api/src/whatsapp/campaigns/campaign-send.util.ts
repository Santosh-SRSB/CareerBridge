import { CAMPAIGN_SEND_DEFAULTS } from './campaign.constants';

/**
 * Result of one Graph API submission, classified so the worker never guesses:
 * - ACCEPTED       Meta returned a message id.
 * - RETRYABLE      Meta answered with an error that proves the message was NOT accepted, and trying again can help.
 * - PERMANENT      Meta rejected this recipient/message; retrying cannot help.
 * - BLOCKER        The problem is the account, credentials or template, not the recipient: pause the campaign,
 *                  keep the recipient queued and do not count an attempt.
 * - UNCERTAIN      The request may or may not have been accepted (timeout, connection reset, 5xx without a body).
 *                  Never retried automatically: a retry could send the message twice.
 */
export type SendOutcome =
  | { kind: 'ACCEPTED'; messageId: string; contactWaId: string | null; raw: unknown }
  | { kind: 'RETRYABLE'; code: string; message: string; retryAfterMs?: number; raw: unknown }
  | { kind: 'PERMANENT'; code: string; message: string; raw: unknown }
  | { kind: 'BLOCKER'; code: string; message: string; raw: unknown }
  | { kind: 'UNCERTAIN'; code: string; message: string; raw?: unknown };

export type GraphResult = {
  /** HTTP status; 0 when no response was received. */
  httpStatus: number;
  body: unknown;
  /** Set when fetch threw. `before_send` = failed before any byte could reach Meta (DNS, refused connection). */
  networkError?: { message: string; phase: 'before_send' | 'unknown' };
  retryAfterSeconds?: number | null;
};

const PERMANENT_RECIPIENT_CODES = new Set([
  100, // invalid parameter
  130472, // number part of an experiment
  131009, // parameter value not valid
  131021, // recipient cannot be sender
  131026, // message undeliverable (not a WhatsApp user, unsupported client, ...)
  131030, // recipient not in allowed list
  131047, // re-engagement message
  131049, // not delivered to maintain healthy ecosystem engagement
  131050, // user opted out of marketing messages
  131051, // unsupported message type
  132005, // translated text too long
  132007, // format character policy violated
  132012, // parameter format mismatch
  470, // message failed: more than 24 hours since the customer last replied
]);

/** Account / credential / template problems that affect every recipient. */
const BLOCKER_CODES = new Set([
  0, // auth exception
  3, // API method capability
  10, // permission denied
  190, // access token expired / invalid
  131031, // account locked
  131042, // business eligibility payment issue
  131045, // phone number not registered
  131048, // spam rate limit hit
  132000, // template parameter count mismatch
  132001, // template does not exist in the language
  132015, // template paused
  132016, // template disabled
  133010, // phone number not registered
  368, // temporarily blocked for policy violations
]);

/** Rate / throughput / temporary errors that prove nothing was accepted. */
const RETRYABLE_CODES = new Set([
  1, // unknown API error (temporary)
  2, // service temporarily unavailable
  4, // too many API calls
  17,
  32,
  613,
  80007, // rate limit issues
  130429, // cloud API throughput reached
  131000, // something went wrong
  131016, // service unavailable
  131056, // pair rate limit hit
  133004, // server temporarily unavailable
  133005,
  133006,
  133016, // too many registration attempts
]);

function errorObject(body: unknown): { code?: number; message?: string; subcode?: number; type?: string } | null {
  if (!body || typeof body !== 'object') return null;
  const error = (body as { error?: unknown }).error;
  if (!error || typeof error !== 'object') return null;
  return error as { code?: number; message?: string; subcode?: number };
}

function metaMessage(error: { message?: string; error_data?: unknown } | null, fallback: string) {
  const details = (error as { error_data?: { details?: string } } | null)?.error_data?.details;
  const text = [error?.message, details].filter(Boolean).join(' - ');
  return (text || fallback).slice(0, 500);
}

export function classifyGraphResult(result: GraphResult): SendOutcome {
  if (result.networkError) {
    // DNS failure / refused connection: the request never left, so a retry cannot duplicate anything.
    if (result.networkError.phase === 'before_send') {
      return { kind: 'RETRYABLE', code: 'NETWORK_UNREACHABLE', message: result.networkError.message.slice(0, 300), raw: null };
    }
    return { kind: 'UNCERTAIN', code: 'NETWORK_ERROR', message: result.networkError.message.slice(0, 300) };
  }

  const { httpStatus, body } = result;
  if (httpStatus >= 200 && httpStatus < 300) {
    const messages = (body as { messages?: Array<{ id?: string }>; contacts?: Array<{ wa_id?: string }> } | null) ?? {};
    const id = messages.messages?.[0]?.id;
    if (id) return { kind: 'ACCEPTED', messageId: id, contactWaId: messages.contacts?.[0]?.wa_id ?? null, raw: body };
    return { kind: 'UNCERTAIN', code: 'NO_MESSAGE_ID', message: 'Meta returned success without a message id.', raw: body };
  }

  const error = errorObject(body);
  const code = typeof error?.code === 'number' ? error.code : undefined;
  const label = code != null ? String(code) : `HTTP_${httpStatus}`;
  const message = metaMessage(error, `Meta API returned HTTP ${httpStatus}`);

  if (httpStatus === 429) {
    return {
      kind: 'RETRYABLE',
      code: label,
      message,
      retryAfterMs: result.retryAfterSeconds ? result.retryAfterSeconds * 1000 : undefined,
      raw: body,
    };
  }
  if (code != null) {
    if (BLOCKER_CODES.has(code)) return { kind: 'BLOCKER', code: label, message, raw: body };
    if (PERMANENT_RECIPIENT_CODES.has(code)) return { kind: 'PERMANENT', code: label, message, raw: body };
    if (RETRYABLE_CODES.has(code)) {
      return { kind: 'RETRYABLE', code: label, message, retryAfterMs: result.retryAfterSeconds ? result.retryAfterSeconds * 1000 : undefined, raw: body };
    }
  }
  if (httpStatus === 401 || httpStatus === 403) return { kind: 'BLOCKER', code: label, message, raw: body };
  if (httpStatus >= 500) {
    // Meta answered with a structured error: the request was refused. No body at all: it may have gone through.
    return error
      ? { kind: 'RETRYABLE', code: label, message, raw: body }
      : { kind: 'UNCERTAIN', code: label, message: `Meta API returned HTTP ${httpStatus} without an error body.`, raw: body };
  }
  return { kind: 'PERMANENT', code: label, message, raw: body };
}

/** Exponential backoff with jitter: base * 2^(attempt-1), capped. `attempt` is the number of attempts already made (>= 1). */
export function computeBackoffMs(
  attempt: number,
  options: { baseMs?: number; maxMs?: number; random?: () => number } = {},
): number {
  const base = options.baseMs ?? CAMPAIGN_SEND_DEFAULTS.baseBackoffMs;
  const max = options.maxMs ?? CAMPAIGN_SEND_DEFAULTS.maxBackoffMs;
  const random = options.random ?? Math.random;
  const exp = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  // 50%..100% of the exponential value so a burst of failures does not retry in lock-step.
  return Math.round(exp * (0.5 + random() * 0.5));
}

/** Minimal fixed-rate pacing: at most `perSecond` acquisitions per second, evenly spaced. */
export function createRateLimiter(
  perSecond: number,
  deps: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
) {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const interval = perSecond > 0 ? 1000 / perSecond : 0;
  let next = 0;
  return {
    async acquire() {
      if (!interval) return;
      const current = now();
      const startAt = Math.max(current, next);
      next = startAt + interval;
      if (startAt > current) await sleep(startAt - current);
    },
  };
}

/** Runs `fn` over `items` with at most `concurrency` in flight; resolves when all have finished. */
export async function runWithConcurrency<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>) {
  let index = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (index < items.length) {
      const item = items[index++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/** Removes anything that looks like an access token before text is stored or shown. */
export function redactSecrets(text: string): string {
  return text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]').replace(/\bEAA[A-Za-z0-9]{8,}/g, '[redacted]');
}

/** Stored provider responses keep Meta ids and errors only; nothing resembling a credential or full recipient data. */
export function sanitizeProviderResponse(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const body = raw as {
    messaging_product?: string;
    messages?: Array<{ id?: string; message_status?: string }>;
    contacts?: Array<{ wa_id?: string }>;
    error?: Record<string, unknown>;
  };
  const out: Record<string, unknown> = {};
  if (body.messages) out.messages = body.messages.map((m) => ({ id: m.id, message_status: m.message_status }));
  if (body.error) {
    const e = body.error as { message?: unknown; type?: unknown; code?: unknown; error_subcode?: unknown; fbtrace_id?: unknown; error_data?: unknown };
    out.error = {
      message: typeof e.message === 'string' ? redactSecrets(e.message).slice(0, 500) : undefined,
      type: e.type,
      code: e.code,
      error_subcode: e.error_subcode,
      fbtrace_id: e.fbtrace_id,
      error_data: e.error_data,
    };
  }
  return Object.keys(out).length ? out : null;
}
