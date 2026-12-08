/** Shared constants and state vocabularies for the WhatsApp bulk campaign module. */

export const CAMPAIGN_STATUSES = ['DRAFT', 'QUEUED', 'PROCESSING', 'PAUSED', 'COMPLETED', 'CANCELLED'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const VALIDATION_STATUSES = ['PENDING', 'VALID', 'INVALID', 'DUPLICATE', 'SUPPRESSED'] as const;
export type ValidationStatus = (typeof VALIDATION_STATUSES)[number];

export const SUBMISSION_STATUSES = [
  'NOT_QUEUED',
  'QUEUED',
  'PROCESSING',
  'SUBMITTED',
  'FAILED',
  'UNCERTAIN',
  'SKIPPED',
] as const;
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];

export const DELIVERY_STATUSES = ['NONE', 'SENT', 'DELIVERED', 'READ', 'FAILED'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export const TEMPLATE_STATUSES = ['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED', 'UNKNOWN'] as const;
export type TemplateStatus = (typeof TEMPLATE_STATUSES)[number];

/** Validation reason codes written to whatsapp_campaign_recipients.validation_reason. */
export const VALIDATION_REASONS = {
  MISSING_PHONE: 'MISSING_PHONE',
  INVALID_PHONE: 'INVALID_PHONE',
  TOO_SHORT: 'TOO_SHORT',
  TOO_LONG: 'TOO_LONG',
  INVALID_COUNTRY: 'INVALID_COUNTRY',
  MISSING_VARIABLE: 'MISSING_VARIABLE',
  DUPLICATE_IN_UPLOAD: 'DUPLICATE_IN_UPLOAD',
  OPTED_OUT: 'OPTED_OUT',
  OWN_BUSINESS_NUMBER: 'OWN_BUSINESS_NUMBER',
  NO_PLATFORM_OPT_IN: 'NO_PLATFORM_OPT_IN',
  NO_CONSENT_RECORD: 'NO_CONSENT_RECORD',
} as const;

export const CAMPAIGN_FILE_LIMITS = {
  /** Uploaded file size cap (bytes). Override with WHATSAPP_CAMPAIGN_MAX_FILE_BYTES. */
  maxBytes: 10 * 1024 * 1024,
  /** Data rows per upload. Override with WHATSAPP_CAMPAIGN_MAX_ROWS. */
  maxRows: 25_000,
  maxColumns: 100,
  maxCellLength: 2_000,
} as const;

export const ALLOWED_UPLOAD_EXTENSIONS = ['.xlsx', '.xls', '.csv'] as const;

export const DEFAULT_COUNTRY = 'IN';

/** Defaults; each can be overridden by a Super Admin setting or environment variable. */
export const CAMPAIGN_SEND_DEFAULTS = {
  ratePerSecond: 10,
  concurrency: 5,
  batchSize: 100,
  maxAttempts: 5,
  /** First retry delay; doubles per attempt (with jitter) up to maxBackoffMs. */
  baseBackoffMs: 30_000,
  maxBackoffMs: 30 * 60_000,
  /** A claimed recipient is owned by a worker for this long before recovery looks at it. */
  leaseMs: 3 * 60_000,
  /** Campaign-level worker lease: one worker chain per campaign. */
  workerLeaseMs: 5 * 60_000,
  /** Timeout for one Graph API request. Beyond this the outcome is UNCERTAIN, never a plain retry. */
  requestTimeoutMs: 20_000,
} as const;

/** Platform setting keys (platform_settings table) owned by this module. */
export const CAMPAIGN_SETTING_KEYS = {
  enabled: 'whatsapp_campaign.enabled',
  unknownNumberPolicy: 'whatsapp_campaign.unknownNumberPolicy',
  ratePerSecond: 'whatsapp_campaign.ratePerSecond',
  concurrency: 'whatsapp_campaign.concurrency',
  maxAttempts: 'whatsapp_campaign.maxAttempts',
  defaultCountry: 'whatsapp_campaign.defaultCountry',
} as const;

export type UnknownNumberPolicy = 'REQUIRE_PLATFORM_OPT_IN' | 'ADMIN_ATTESTATION';
export const UNKNOWN_NUMBER_POLICIES: UnknownNumberPolicy[] = ['REQUIRE_PLATFORM_OPT_IN', 'ADMIN_ATTESTATION'];

/** Task payload types handled by POST /whatsapp/tasks/run. */
export const CAMPAIGN_TASK_TYPES = {
  dispatch: 'campaign_dispatch',
  recover: 'campaign_recover',
} as const;

export const TEMPLATE_DEFAULT = {
  name: 'careerbridge_multiple_opportunities',
  language: 'en',
} as const;

/** Inbound keywords (whole message, case-insensitive) that opt a number out of campaign messages. */
export const OPT_OUT_KEYWORDS = ['stop', 'stop all', 'unsubscribe', 'opt out', 'optout', 'end', 'quit'] as const;
