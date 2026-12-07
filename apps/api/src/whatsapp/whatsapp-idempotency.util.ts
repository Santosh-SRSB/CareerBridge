import { createHash } from 'node:crypto';

/**
 * Idempotency of outbound WhatsApp messages.
 *
 * The *logical identity* of a message is (recipient, message type, interview, candidate, exact payload).
 * Its sha-256 is stored in `whatsapp_messages.idempotency_key`, which is UNIQUE in PostgreSQL, so of
 * any number of concurrent requests (across processes and instances) exactly one can insert the row
 * and therefore be allowed to call Meta.
 *
 * What distinguishes legitimately different messages (they get different keys):
 *  - different candidates/numbers  → `to`, `candidateId`
 *  - different interviews          → `interviewId`
 *  - different message types       → `messageType` (every reminder kind has its own type and template)
 *  - a rescheduled interview       → the payload carries the new date/time
 *
 * Key lifecycle:
 *  - claimed (QUEUED) before the request to Meta is made;
 *  - kept after Meta ACCEPTS it (SENT/DELIVERED/READ), for CONFIRMED_HOLD_MS, so a retried task or a
 *    double click cannot send it twice — afterwards the same text may legitimately be sent again;
 *  - kept while the outcome is UNKNOWN (timeout / network error / 5xx / process died mid-send) for
 *    UNCONFIRMED_HOLD_MS. Meta may have accepted the message, so the key is never released early;
 *  - RELEASED (set to NULL) only on a definite refusal by Meta, so a corrected retry can go out.
 */
export const CONFIRMED_HOLD_MS = 30 * 60 * 1000;
export const UNCONFIRMED_HOLD_MS = 24 * 60 * 60 * 1000;

export function idempotencyKeyFor(input: {
  to: string;
  messageType: string;
  interviewId: string | null;
  candidateId?: string | null;
  payloadJson: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'wa-out/v1',
        input.to,
        input.messageType,
        input.interviewId ?? '',
        input.candidateId ?? '',
        input.payloadJson,
      ]),
    )
    .digest('hex');
}

export type ExistingClaim = {
  id: string;
  status: string;
  createdAt: Date;
  whatsappMessageId: string | null;
};

export type ClaimVerdict =
  /** Meta accepted an identical message recently: do not send again, report it as already sent. */
  | 'confirmed_duplicate'
  /** An identical send is in flight, or its outcome is unknown: do not send, do not claim success. */
  | 'unconfirmed_duplicate'
  /** The earlier claim has expired: it may be retired and the message sent again. */
  | 'retire';

export function judgeExistingClaim(existing: ExistingClaim, now = Date.now()): ClaimVerdict {
  const age = now - existing.createdAt.getTime();
  if (existing.status === 'SENT' || existing.status === 'DELIVERED' || existing.status === 'READ') {
    return age < CONFIRMED_HOLD_MS ? 'confirmed_duplicate' : 'retire';
  }
  if (existing.status === 'QUEUED') {
    return age < UNCONFIRMED_HOLD_MS ? 'unconfirmed_duplicate' : 'retire';
  }
  // FAILED rows release their key; anything else should never hold one.
  return 'retire';
}

/** Prisma unique-constraint violation, without importing the Prisma runtime into this util. */
export function isUniqueViolation(err: unknown): boolean {
  return Boolean(err) && typeof err === 'object' && (err as { code?: unknown }).code === 'P2002';
}
