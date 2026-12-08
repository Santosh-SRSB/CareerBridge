import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyGraphResult,
  computeBackoffMs,
  createRateLimiter,
  runWithConcurrency,
  sanitizeProviderResponse,
} from './campaign-send.util';
import {
  extractStatusEvents,
  isOptOutKeyword,
  opaqueDataFor,
  reconcileEvent,
  recipientIdFromOpaque,
  type RecipientLifecycle,
} from './campaign-reconcile.util';
import { OPT_OUT_KEYWORDS } from './campaign.constants';

const err = (httpStatus: number, code: number, message = 'm') => ({ httpStatus, body: { error: { code, message } } });

describe('Cloud API outcome classification', () => {
  it('accepts only a response that carries a message id', () => {
    const ok = classifyGraphResult({ httpStatus: 200, body: { messages: [{ id: 'wamid.1' }], contacts: [{ wa_id: '91' }] } });
    assert.equal(ok.kind, 'ACCEPTED');
    assert.equal(ok.kind === 'ACCEPTED' && ok.messageId, 'wamid.1');
    assert.equal(classifyGraphResult({ httpStatus: 200, body: {} }).kind, 'UNCERTAIN');
  });

  it('retries throttling and transient errors, never blindly retries permanent failures', () => {
    assert.equal(classifyGraphResult(err(429, 130429)).kind, 'RETRYABLE');
    const throttled = classifyGraphResult({ ...err(429, 80007), retryAfterSeconds: 30 });
    assert.equal(throttled.kind === 'RETRYABLE' && throttled.retryAfterMs, 30_000);
    assert.equal(classifyGraphResult(err(503, 131016)).kind, 'RETRYABLE');
    assert.equal(classifyGraphResult(err(400, 131026)).kind, 'PERMANENT');
    assert.equal(classifyGraphResult(err(400, 131047)).kind, 'PERMANENT');
    assert.equal(classifyGraphResult(err(400, 132012)).kind, 'PERMANENT');
    // Template-level problems affect everyone: they pause the campaign instead.
    assert.equal(classifyGraphResult(err(400, 132001)).kind, 'BLOCKER');
    assert.equal(classifyGraphResult(err(400, 99999)).kind, 'PERMANENT');
  });

  it('treats credential / account problems as campaign-wide blockers, not recipient failures', () => {
    for (const code of [190, 131031, 131042]) assert.equal(classifyGraphResult(err(code === 190 ? 401 : 400, code)).kind, 'BLOCKER', String(code));
    assert.equal(classifyGraphResult({ httpStatus: 403, body: {} }).kind, 'BLOCKER');
  });

  it('parks unknown outcomes instead of retrying them (no duplicate messages)', () => {
    assert.equal(classifyGraphResult({ httpStatus: 0, body: null, networkError: { message: 'socket hang up', phase: 'unknown' } }).kind, 'UNCERTAIN');
    assert.equal(classifyGraphResult({ httpStatus: 502, body: 'Bad gateway' }).kind, 'UNCERTAIN');
    // A request that never left the machine is safe to retry.
    assert.equal(classifyGraphResult({ httpStatus: 0, body: null, networkError: { message: 'ENOTFOUND', phase: 'before_send' } }).kind, 'RETRYABLE');
  });

  it('never stores tokens or phone numbers from provider responses', () => {
    const cleaned = JSON.stringify(sanitizeProviderResponse({ messages: [{ id: 'wamid.1' }], contacts: [{ input: '+919876543210', wa_id: '919876543210' }], access_token: 'TEST_ACCESS_TOKEN', error: { message: 'Bearer TEST_ACCESS_TOKEN bad' } }));
    assert.ok(!/TEST_ACCESS_TOKEN/.test(cleaned));
    assert.ok(/Bearer \[redacted\]/.test(cleaned));
    assert.ok(/wamid\.1/.test(cleaned));
    assert.ok(!/919876543210/.test(cleaned));
  });
});

describe('backoff, pacing and concurrency', () => {
  it('backs off exponentially with jitter and a cap', () => {
    const none = () => 1;
    const half = () => 0;
    assert.equal(computeBackoffMs(1, { baseMs: 1000, maxMs: 60_000, random: none }), 1000);
    assert.equal(computeBackoffMs(2, { baseMs: 1000, maxMs: 60_000, random: none }), 2000);
    assert.equal(computeBackoffMs(4, { baseMs: 1000, maxMs: 60_000, random: none }), 8000);
    assert.equal(computeBackoffMs(20, { baseMs: 1000, maxMs: 60_000, random: none }), 60_000);
    assert.equal(computeBackoffMs(3, { baseMs: 1000, maxMs: 60_000, random: half }), 2000);
  });

  it('bounds parallelism and runs every item exactly once', async () => {
    let running = 0;
    let peak = 0;
    const seen: number[] = [];
    await runWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3, async (n) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      seen.push(n);
      running -= 1;
    });
    assert.ok(peak <= 3 && peak >= 2);
    assert.deepEqual(seen.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('keeps going after one item throws', async () => {
    const seen: number[] = [];
    await runWithConcurrency([1, 2, 3], 2, async (n) => {
      if (n === 2) throw new Error('boom');
      seen.push(n);
    }).catch(() => undefined);
    assert.ok(seen.includes(1));
  });

  it('paces requests to the configured rate', async () => {
    const limiter = createRateLimiter(50);
    const started = Date.now();
    for (let i = 0; i < 10; i += 1) await limiter.acquire();
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 80, `10 acquisitions at 50/s took ${elapsed}ms`);
  });
});

const base = (over: Partial<RecipientLifecycle> = {}): RecipientLifecycle => ({
  submissionStatus: 'SUBMITTED',
  deliveryStatus: 'NONE',
  submittedAt: new Date('2026-12-07T10:00:00Z'),
  sentAt: null,
  deliveredAt: null,
  readAt: null,
  failedAt: null,
  failureCode: null,
  failureReason: null,
  ...over,
});
const at = (s: string) => new Date(`2026-12-07T10:${s}Z`);
const ev = (type: 'sent' | 'delivered' | 'read' | 'failed', time: string | null, extra: object = {}) => ({
  type,
  at: time ? at(time) : null,
  errorCode: null,
  errorMessage: null,
  ...extra,
});
const apply = (state: RecipientLifecycle, ...events: Array<ReturnType<typeof ev>>) => {
  let current = state;
  for (const e of events) current = { ...current, ...reconcileEvent(current, e, new Date('2026-12-07T11:00:00Z')).update };
  return current;
};

describe('webhook reconciliation', () => {
  it('moves forward and records the real Meta timestamps', () => {
    const out = apply(base(), ev('sent', '01:00'), ev('delivered', '02:00'), ev('read', '03:00'));
    assert.equal(out.deliveryStatus, 'READ');
    assert.equal(out.sentAt?.toISOString(), at('01:00').toISOString());
    assert.equal(out.deliveredAt?.toISOString(), at('02:00').toISOString());
    assert.equal(out.readAt?.toISOString(), at('03:00').toISOString());
  });

  it('is order independent: late sent/delivered never downgrade read, timestamps are kept', () => {
    const forward = apply(base(), ev('sent', '01:00'), ev('delivered', '02:00'), ev('read', '03:00'));
    const shuffled = apply(base(), ev('read', '03:00'), ev('sent', '01:00'), ev('delivered', '02:00'));
    assert.deepEqual(shuffled, forward);
  });

  it('is idempotent for duplicate deliveries of the same event', () => {
    const once = apply(base(), ev('delivered', '02:00'));
    const result = reconcileEvent(once, ev('delivered', '02:00'), new Date());
    assert.equal(result.changed, false);
  });

  it('does not fabricate a timestamp when Meta sent none (uses the receipt time only for failures/submission)', () => {
    const out = apply(base(), ev('delivered', null));
    assert.equal(out.deliveryStatus, 'DELIVERED');
    assert.equal(out.deliveredAt, null);
  });

  it('records Meta’s failure code and reason, and delivery proof overrides an earlier failure', () => {
    const failed = apply(base({ deliveryStatus: 'SENT' }), ev('failed', '05:00', { errorCode: '131026', errorMessage: 'Undeliverable' }));
    assert.equal(failed.deliveryStatus, 'FAILED');
    assert.equal(failed.failureCode, '131026');
    assert.equal(failed.failureReason, 'Undeliverable');
    assert.equal(apply(failed, ev('delivered', '04:00')).deliveryStatus, 'DELIVERED');
  });

  it('ignores a failure that arrives after delivery', () => {
    const delivered = apply(base(), ev('delivered', '02:00'));
    const after = apply(delivered, ev('failed', '09:00', { errorCode: '131026' }));
    assert.equal(after.deliveryStatus, 'DELIVERED');
    assert.equal(after.failedAt, null);
  });

  it('a webhook resolves an UNCERTAIN submission to SUBMITTED', () => {
    const out = apply(base({ submissionStatus: 'UNCERTAIN', submittedAt: null }), ev('sent', '01:00'));
    assert.equal(out.submissionStatus, 'SUBMITTED');
    assert.equal(out.submittedAt?.toISOString(), at('01:00').toISOString());
  });
});

describe('webhook payload extraction', () => {
  const body = {
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            value: {
              statuses: [
                { id: 'wamid.A', status: 'delivered', timestamp: '1796639835', biz_opaque_callback_data: 'cbr:rec-1' },
                { id: 'wamid.B', status: 'failed', timestamp: '1796639836', errors: [{ code: 131026, title: 'Undeliverable', message: 'Message undeliverable' }] },
                { id: 'wamid.C', status: 'deleted', timestamp: '1' },
                { status: 'sent', timestamp: '1' },
              ],
            },
          },
        ],
      },
    ],
  };

  it('extracts supported statuses, error details and callback data, skipping the rest', () => {
    const events = extractStatusEvents(body as any);
    assert.equal(events.length, 2);
    assert.equal(events[0]!.at?.getTime(), 1796639835 * 1000);
    assert.equal(events[0]!.opaqueData, 'cbr:rec-1');
    assert.equal(events[1]!.errorCode, '131026');
    assert.match(events[1]!.errorMessage ?? '', /undeliverable/i);
  });

  it('gives identical events identical keys (dedupe) and different statuses different keys', () => {
    const a = extractStatusEvents(body as any);
    const b = extractStatusEvents(body as any);
    assert.equal(a[0]!.eventKey, b[0]!.eventKey);
    assert.notEqual(a[0]!.eventKey, a[1]!.eventKey);
  });

  it('round-trips the opaque callback data', () => {
    assert.equal(recipientIdFromOpaque(opaqueDataFor('3f2b8c1e-9d4a-4b6e-8f10-2a7c5d9e1b34')), '3f2b8c1e-9d4a-4b6e-8f10-2a7c5d9e1b34');
    assert.equal(recipientIdFromOpaque('other:thing'), null);
    assert.equal(recipientIdFromOpaque(null), null);
  });
});

describe('opt-out keywords', () => {
  it('matches whole-message keywords only', () => {
    for (const text of ['STOP', ' stop. ', 'Unsubscribe', 'stop all']) assert.equal(isOptOutKeyword(text, OPT_OUT_KEYWORDS), text !== 'stop all' || OPT_OUT_KEYWORDS.includes('stop all'), text);
    assert.equal(isOptOutKeyword('please do not stop sending jobs', OPT_OUT_KEYWORDS), false);
    assert.equal(isOptOutKeyword('', OPT_OUT_KEYWORDS), false);
  });
});
