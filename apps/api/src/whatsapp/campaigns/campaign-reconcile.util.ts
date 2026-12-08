import { createHash } from 'crypto';
import type { DeliveryStatus, SubmissionStatus } from './campaign.constants';
import type { WhatsAppWebhookBody } from '../whatsapp.types';

export type StatusEventType = 'sent' | 'delivered' | 'read' | 'failed';

export type NormalizedStatusEvent = {
  metaMessageId: string;
  type: StatusEventType;
  /** Meta's own timestamp for the event; null when Meta did not send one. Never substituted. */
  at: Date | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** biz_opaque_callback_data echoed by Meta (we set it to `cbr:<recipientId>`). */
  opaqueData: string | null;
  eventKey: string;
  /** Sanitised copy of the status object (no phone numbers, no pricing blobs). */
  payload: Record<string, unknown>;
};

const OPAQUE_PREFIX = 'cbr:';

export function opaqueDataFor(recipientId: string) {
  return `${OPAQUE_PREFIX}${recipientId}`;
}

export function recipientIdFromOpaque(value: string | null | undefined): string | null {
  if (!value || !value.startsWith(OPAQUE_PREFIX)) return null;
  const id = value.slice(OPAQUE_PREFIX.length);
  return /^[0-9a-f-]{36}$/i.test(id) ? id : null;
}

/** Statuses Meta reports for a sent message that map onto our lifecycle. Others (deleted, warning) are ignored. */
export function extractStatusEvents(body: WhatsAppWebhookBody): NormalizedStatusEvent[] {
  const events: NormalizedStatusEvent[] = [];
  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      for (const status of (change.value?.statuses ?? []) as Array<{
        id?: string;
        status?: string;
        timestamp?: string;
        errors?: Array<{ code?: number | string; title?: string; message?: string; error_data?: { details?: string } }>;
        biz_opaque_callback_data?: string;
      }>) {
        const type = (status.status || '').toLowerCase();
        if (!status.id || (type !== 'sent' && type !== 'delivered' && type !== 'read' && type !== 'failed')) continue;
        const seconds = Number(status.timestamp);
        const at = Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : null;
        const error = status.errors?.[0];
        const errorCode = error?.code != null ? String(error.code) : null;
        const errorMessage = error
          ? [error.title, error.message, error.error_data?.details].filter(Boolean).join(' - ').slice(0, 500) || null
          : null;
        events.push({
          metaMessageId: status.id,
          type,
          at,
          errorCode,
          errorMessage,
          opaqueData: status.biz_opaque_callback_data ?? null,
          eventKey: createHash('sha256')
            .update([status.id, type, status.timestamp ?? '', errorCode ?? ''].join('|'))
            .digest('hex'),
          payload: {
            id: status.id,
            status: type,
            timestamp: status.timestamp ?? null,
            errors: status.errors?.map((e) => ({ code: e.code, title: e.title, message: e.message?.slice(0, 300) })),
          },
        });
      }
    }
  }
  return events;
}

export type RecipientLifecycle = {
  submissionStatus: SubmissionStatus | string;
  deliveryStatus: DeliveryStatus | string;
  submittedAt: Date | null;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
  failureCode: string | null;
  failureReason: string | null;
};

const RANK: Record<string, number> = { NONE: 0, SENT: 1, DELIVERED: 2, READ: 3 };

function earliest(existing: Date | null, incoming: Date | null): Date | null {
  if (!incoming) return existing;
  if (!existing) return incoming;
  return incoming.getTime() < existing.getTime() ? incoming : existing;
}

/**
 * Applies one webhook status to a recipient. Pure and order-independent:
 * - progress is monotonic (SENT < DELIVERED < READ); a late "sent" never downgrades a "read";
 * - each timestamp is the earliest Meta timestamp seen for that stage and is never invented;
 * - proof of delivery (delivered/read) wins over an earlier "failed" that arrived out of order;
 * - a "failed" that arrives after delivery is kept in the event history but does not change the status;
 * - any status for a message means Meta accepted it, which resolves an UNCERTAIN / in-flight submission.
 */
export function reconcileEvent(
  current: RecipientLifecycle,
  event: Pick<NormalizedStatusEvent, 'type' | 'at' | 'errorCode' | 'errorMessage'>,
  receivedAt: Date,
): { update: Partial<RecipientLifecycle>; changed: boolean } {
  const next: RecipientLifecycle = { ...current };

  if (['QUEUED', 'PROCESSING', 'UNCERTAIN', 'NOT_QUEUED'].includes(String(current.submissionStatus))) {
    next.submissionStatus = 'SUBMITTED';
    next.submittedAt = current.submittedAt ?? event.at ?? receivedAt;
  }

  const currentRank = RANK[String(current.deliveryStatus)] ?? -1;
  if (event.type === 'failed') {
    if (currentRank >= RANK.DELIVERED!) {
      // Already delivered: history only.
    } else {
      next.deliveryStatus = 'FAILED';
      next.failedAt = earliest(current.failedAt, event.at ?? receivedAt);
      next.failureCode = event.errorCode ?? current.failureCode;
      next.failureReason = event.errorMessage ?? current.failureReason;
    }
  } else {
    const rank = RANK[event.type.toUpperCase()]!;
    if (event.type === 'sent') next.sentAt = earliest(current.sentAt, event.at);
    if (event.type === 'delivered') next.deliveredAt = earliest(current.deliveredAt, event.at);
    if (event.type === 'read') next.readAt = earliest(current.readAt, event.at);
    // FAILED (rank -1 here) is overridden by any positive delivery evidence; otherwise only move forward.
    if (current.deliveryStatus === 'FAILED' ? rank >= RANK.DELIVERED! : rank > currentRank) {
      next.deliveryStatus = event.type.toUpperCase();
    }
  }

  const update: Partial<RecipientLifecycle> = {};
  for (const key of Object.keys(next) as Array<keyof RecipientLifecycle>) {
    const a = next[key];
    const b = current[key];
    const same = a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b;
    if (!same) (update as Record<string, unknown>)[key] = a;
  }
  return { update, changed: Object.keys(update).length > 0 };
}

/** True when the whole inbound message is an opt-out keyword (STOP, UNSUBSCRIBE, ...). */
export function isOptOutKeyword(text: string | null | undefined, keywords: readonly string[]): boolean {
  if (!text) return false;
  const normalised = text.trim().toLowerCase().replace(/[.!\s]+$/g, '').replace(/\s+/g, ' ');
  return keywords.includes(normalised);
}
