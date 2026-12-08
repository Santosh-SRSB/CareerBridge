import { Prisma } from '../../prisma/client';

/**
 * Metric definitions, shared by the overview, progress, history and report filters so every screen agrees.
 * All of them are derived from persisted recipient rows; nothing is estimated.
 *
 *  recipients  eligible (VALID) recipients of the campaign
 *  queued      waiting for a worker (including those waiting out a retry delay)
 *  processing  claimed by a worker right now
 *  submitted   accepted by the WhatsApp Cloud API (a Meta message id exists) - NOT delivery
 *  sent        Meta reported sent, delivered or read (cumulative)
 *  delivered   Meta reported delivered or read (cumulative)
 *  read        Meta reported read
 *  failed      the API refused it (permanently / retries exhausted) or Meta reported a delivery failure
 *  uncertain   the API call's outcome is unknown; not retried automatically
 *  skipped     never sent because the campaign was cancelled
 *  pending     eligible, not failed, and not yet delivered/read
 */
export const RECIPIENT_STATS_SQL = Prisma.sql`
  COUNT(*) FILTER (WHERE r.validation_status = 'VALID')::int AS "recipients",
  COUNT(*) FILTER (WHERE r.validation_status = 'VALID' AND r.submission_status = 'QUEUED')::int AS "queued",
  COUNT(*) FILTER (WHERE r.validation_status = 'VALID' AND r.submission_status = 'PROCESSING')::int AS "processing",
  COUNT(*) FILTER (WHERE r.validation_status = 'VALID' AND r.submission_status = 'SUBMITTED')::int AS "submitted",
  COUNT(*) FILTER (WHERE r.validation_status = 'VALID' AND r.delivery_status IN ('SENT', 'DELIVERED', 'READ'))::int AS "sent",
  COUNT(*) FILTER (WHERE r.validation_status = 'VALID' AND r.delivery_status IN ('DELIVERED', 'READ'))::int AS "delivered",
  COUNT(*) FILTER (WHERE r.validation_status = 'VALID' AND r.delivery_status = 'READ')::int AS "read",
  COUNT(*) FILTER (WHERE r.validation_status = 'VALID' AND (r.submission_status = 'FAILED' OR r.delivery_status = 'FAILED'))::int AS "failed",
  COUNT(*) FILTER (WHERE r.validation_status = 'VALID' AND r.submission_status = 'UNCERTAIN')::int AS "uncertain",
  COUNT(*) FILTER (WHERE r.validation_status = 'VALID' AND r.submission_status = 'SKIPPED')::int AS "skipped",
  COUNT(*) FILTER (
    WHERE r.validation_status = 'VALID'
      AND r.submission_status NOT IN ('FAILED', 'SKIPPED')
      AND r.delivery_status IN ('NONE', 'SENT')
  )::int AS "pending"
`;

export type RecipientStats = {
  recipients: number;
  queued: number;
  processing: number;
  submitted: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  uncertain: number;
  skipped: number;
  pending: number;
};

export const EMPTY_STATS: RecipientStats = {
  recipients: 0,
  queued: 0,
  processing: 0,
  submitted: 0,
  sent: 0,
  delivered: 0,
  read: 0,
  failed: 0,
  uncertain: 0,
  skipped: 0,
  pending: 0,
};

export function shapeStats(row: Record<string, unknown> | undefined | null): RecipientStats {
  const out = { ...EMPTY_STATS };
  if (!row) return out;
  for (const key of Object.keys(EMPTY_STATS) as Array<keyof RecipientStats>) out[key] = Number(row[key] ?? 0);
  return out;
}

export const RECIPIENT_FILTERS = [
  'all',
  'submitted',
  'sent',
  'delivered',
  'read',
  'failed',
  'pending',
  'uncertain',
  'invalid',
  'duplicate',
  'suppressed',
] as const;
export type RecipientFilter = (typeof RECIPIENT_FILTERS)[number];

/** Prisma `where` equivalent of the metric definitions above (same semantics as RECIPIENT_STATS_SQL). */
export function recipientFilterWhere(filter: RecipientFilter | undefined): Prisma.WhatsAppCampaignRecipientWhereInput {
  const valid: Prisma.WhatsAppCampaignRecipientWhereInput = { validationStatus: 'VALID' };
  switch (filter) {
    case 'submitted':
      return { ...valid, submissionStatus: 'SUBMITTED' };
    case 'sent':
      return { ...valid, deliveryStatus: { in: ['SENT', 'DELIVERED', 'READ'] } };
    case 'delivered':
      return { ...valid, deliveryStatus: { in: ['DELIVERED', 'READ'] } };
    case 'read':
      return { ...valid, deliveryStatus: 'READ' };
    case 'failed':
      return { ...valid, OR: [{ submissionStatus: 'FAILED' }, { deliveryStatus: 'FAILED' }] };
    case 'pending':
      return { ...valid, submissionStatus: { notIn: ['FAILED', 'SKIPPED'] }, deliveryStatus: { in: ['NONE', 'SENT'] } };
    case 'uncertain':
      return { ...valid, submissionStatus: 'UNCERTAIN' };
    case 'invalid':
      return { validationStatus: 'INVALID' };
    case 'duplicate':
      return { validationStatus: 'DUPLICATE' };
    case 'suppressed':
      return { validationStatus: 'SUPPRESSED' };
    default:
      return {};
  }
}

export function isRecipientFilter(value: string | undefined): value is RecipientFilter {
  return Boolean(value) && (RECIPIENT_FILTERS as readonly string[]).includes(value as string);
}

/** Searchable by candidate name, phone number (any formatting) or Meta message id. */
export function recipientSearchWhere(search: string | undefined): Prisma.WhatsAppCampaignRecipientWhereInput | null {
  const term = (search || '').trim().slice(0, 100);
  if (!term) return null;
  const digits = term.replace(/\D/g, '');
  const or: Prisma.WhatsAppCampaignRecipientWhereInput[] = [
    { candidateName: { contains: term, mode: 'insensitive' } },
    { metaMessageId: { contains: term } },
  ];
  if (digits.length >= 3) or.push({ phoneE164: { contains: digits } }, { rawPhone: { contains: term } });
  return { OR: or };
}

/** Campaign-level status label shown next to the counts. */
export function campaignProgressPercent(stats: RecipientStats): number {
  if (!stats.recipients) return 0;
  const finished = stats.recipients - stats.queued - stats.processing - stats.skipped;
  return Math.max(0, Math.min(100, Math.round((finished / stats.recipients) * 100)));
}
