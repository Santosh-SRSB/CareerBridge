/**
 * WhatsApp bulk campaigns (Admin → Send): shared types and pure helpers.
 * Nothing here talks to Meta or holds credentials; the browser only ever calls the CareerBridge API.
 */

// ---------------------------------------------------------------------------------------------- types

export type CampaignStatus = 'DRAFT' | 'QUEUED' | 'PROCESSING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED';

export type CampaignStats = {
  recipients: number;
  queued: number;
  processing: number;
  submitted: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  uncertain: number;
  /** Never sent because the campaign was cancelled. */
  skipped: number;
  pending: number;
};

export type CampaignSummary = {
  id: string;
  code: string;
  name: string | null;
  status: CampaignStatus;
  template: { id: string | null; name: string; language: string | null } | null;
  createdBy: { id: string; label: string | null };
  createdAt: string;
  confirmedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  sourceFileName: string | null;
  columns: string[] | null;
  columnMapping: {
    phoneColumn?: string | null;
    nameColumn?: string | null;
    emailColumn?: string | null;
    variables?: Record<string, VariableSpecInput>;
  } | null;
  defaultCountry: string | null;
  pausedReason: string | null;
  lastError: string | null;
  consentAttested: boolean;
  totalRows: number;
  progressPercent: number;
  stats: CampaignStats;
};

export type ValidationSummary = {
  totalRows: number;
  emptyRows: number;
  validUnique: number;
  invalid: number;
  duplicates: number;
  suppressed: number;
  eligible: number;
  reasons: Array<{ status: string; reason: string | null; count: number }>;
  consentBasis: Array<{ basis: string | null; count: number }>;
  needsAttestation: boolean;
};

export type VariableSource = 'COLUMN' | 'STATIC' | 'CANDIDATE_NAME';

export type VariableSpecInput = {
  source: string;
  column?: string;
  staticValue?: string;
  fallback?: string;
};

export type CampaignTemplate = {
  id: string;
  name: string;
  language: string;
  category: string;
  status: string;
  statusSource: string;
  active: boolean;
  displayName: string | null;
  headerText: string | null;
  bodyText: string | null;
  footerText: string | null;
  ctaLabel: string | null;
  ctaType: 'STATIC_URL';
  ctaUrl: string | null;
  bodyVariableCount: number;
  variableMapping: Array<{ index: number; label?: string; source: VariableSource; column?: string; staticValue?: string; fallback?: string }>;
  metaRejectedReason: string | null;
  lastSyncedAt: string | null;
  activatedAt: string | null;
  executable: boolean;
  blockers: string[];
};

export type CampaignDetail = {
  campaign: CampaignSummary;
  validation: ValidationSummary;
  template: CampaignTemplate | null;
  policy: { unknownNumberPolicy: string };
  idempotentReplay?: boolean;
  suggestion?: { phoneColumn?: string | null; nameColumn?: string | null; emailColumn?: string | null };
};

export type CampaignPreview = {
  template: CampaignTemplate;
  preview: {
    header: string | null;
    body: string | null;
    footer: string | null;
    button: { label: string; url: string } | null;
    bodyAvailable: boolean;
  };
  sample: { rowNumber: number; candidateName: string | null; params: string[] } | null;
};

export type CampaignListResult = {
  items: CampaignSummary[];
  pagination: { page: number; pageSize: number; total: number };
};

export type OverviewTotals = CampaignStats & { campaigns: number };

export type CampaignOverview = {
  range: { from: string; to: string; label: string };
  totals: OverviewTotals;
  chart: Array<{
    day: string;
    campaigns: number;
    recipients: number;
    submitted: number;
    sent: number;
    delivered: number;
    read: number;
    failed: number;
  }>;
  timezone: string;
  basis: string;
};

export type CampaignConfig = {
  enabled: boolean;
  defaultCountry: string;
  consentPolicy: string;
  limits: { maxFileBytes: number; maxRows: number };
  acceptedExtensions: string[];
  canManage: boolean;
  metaLookupConfigured: boolean;
};

export type RecipientRow = {
  id: string;
  rowNumber: number;
  candidateName: string | null;
  phone: string | null;
  campaignCode: string;
  campaignName: string | null;
  templateName: string | null;
  validationStatus: string;
  validationReason: string | null;
  validationDetail: string | null;
  submissionStatus: string;
  deliveryStatus: string;
  metaMessageId: string | null;
  failureCode: string | null;
  failureReason: string | null;
  attemptCount: number;
  createdAt: string;
  submittedAt: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
};

export type RecipientListResult = {
  items: RecipientRow[];
  pagination: { page: number; pageSize: number; total: number };
};

export type RecipientEvent = {
  id: string;
  source: string;
  eventType: string;
  eventTimestamp: string | null;
  receivedAt: string;
  errorCode: string | null;
  errorMessage: string | null;
};

export type CampaignSettings = {
  enabled: boolean;
  unknownNumberPolicy: 'REQUIRE_PLATFORM_OPT_IN' | 'ADMIN_ATTESTATION';
  ratePerSecond: number;
  concurrency: number;
  maxAttempts: number;
  defaultCountry: string;
  batchSize: number;
};

export type CampaignOperations = {
  activeCampaigns: CampaignSummary[];
  queueDepth: Array<{ submissionStatus: string; count: number }>;
  possiblyStalledCampaigns: number;
  failuresLast24h: Array<{ code: string | null; count: number }>;
  campaignsByStatus: Array<{ status: string; count: number }>;
};

export type SuppressionRow = {
  id: string;
  phoneE164: string;
  reason: string;
  source: string;
  note: string | null;
  createdAt: string;
};

export type TemplateListResult = { metaLookupConfigured: boolean; items: CampaignTemplate[] };

// ---------------------------------------------------------------------------------------------- date filters

export const DATE_PRESETS = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'last7', label: 'Last 7 Days' },
  { id: 'last30', label: 'Last 30 Days' },
  { id: 'this_month', label: 'This Month' },
  { id: 'custom', label: 'Custom Range' },
] as const;

export type DatePresetId = (typeof DATE_PRESETS)[number]['id'];

export type DateFilter = { preset: DatePresetId; from: string; to: string };

export const DEFAULT_DATE_FILTER: DateFilter = { preset: 'last30', from: '', to: '' };

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Returns an error message when the filter cannot be sent, otherwise null. */
export function dateFilterError(filter: DateFilter): string | null {
  if (filter.preset !== 'custom') return null;
  if (!ISO_DAY.test(filter.from) || !ISO_DAY.test(filter.to)) return 'Choose both a start and an end date.';
  if (filter.to < filter.from) return 'The end date is before the start date.';
  const days = (Date.parse(`${filter.to}T00:00:00Z`) - Date.parse(`${filter.from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > 366) return 'The date range cannot exceed 366 days.';
  return null;
}

/** Query string for the overview / history / filtered export. Omits empty values. */
export function buildQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '' || value === false) continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export function dateFilterParams(filter: DateFilter): Record<string, string> {
  if (filter.preset === 'custom') return { preset: 'custom', from: filter.from, to: filter.to };
  return { preset: filter.preset };
}

// ---------------------------------------------------------------------------------------------- statuses

export const CAMPAIGN_STATUS_LABEL: Record<CampaignStatus, string> = {
  DRAFT: 'Draft',
  QUEUED: 'Queued',
  PROCESSING: 'Sending',
  PAUSED: 'Paused',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};

export type PillTone = 'ok' | 'warn' | 'bad' | 'neutral';

export function campaignStatusTone(status: string): PillTone {
  if (status === 'COMPLETED') return 'ok';
  if (status === 'CANCELLED') return 'bad';
  if (status === 'DRAFT' || status === 'QUEUED' || status === 'PROCESSING' || status === 'PAUSED') return 'warn';
  return 'neutral';
}

export function campaignStatusLabel(status: string): string {
  return CAMPAIGN_STATUS_LABEL[status as CampaignStatus] ?? status;
}

export const HISTORY_STATUS_OPTIONS: Array<{ id: string; label: string }> = [
  { id: '', label: 'All statuses' },
  { id: 'DRAFT', label: 'Drafts' },
  { id: 'QUEUED', label: 'Queued' },
  { id: 'PROCESSING', label: 'Sending' },
  { id: 'PAUSED', label: 'Paused' },
  { id: 'COMPLETED', label: 'Completed' },
  { id: 'CANCELLED', label: 'Cancelled' },
];

export const TEMPLATE_STATUS_LABEL: Record<string, string> = {
  PENDING_REVIEW: 'Pending Meta review',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  PAUSED: 'Paused',
  DISABLED: 'Disabled',
  UNKNOWN: 'Unknown',
};

export function templateStatusLabel(status: string): string {
  return TEMPLATE_STATUS_LABEL[status] ?? status;
}

export function templateStatusTone(status: string): PillTone {
  if (status === 'APPROVED') return 'ok';
  if (status === 'REJECTED' || status === 'DISABLED') return 'bad';
  if (status === 'PENDING_REVIEW' || status === 'PAUSED') return 'warn';
  return 'neutral';
}

/** Actual WhatsApp status shown in the report: submission is "accepted by API", never "delivered". */
export function submissionLabel(status: string): string {
  switch (status) {
    case 'NOT_QUEUED':
      return 'Not queued';
    case 'QUEUED':
      return 'Queued';
    case 'PROCESSING':
      return 'Submitting';
    case 'SUBMITTED':
      return 'Accepted by WhatsApp API';
    case 'FAILED':
      return 'Failed';
    case 'UNCERTAIN':
      return 'Outcome unknown';
    case 'SKIPPED':
      return 'Skipped';
    default:
      return status;
  }
}

export function deliveryLabel(status: string): string {
  switch (status) {
    case 'NONE':
      return 'Awaiting update';
    case 'SENT':
      return 'Sent';
    case 'DELIVERED':
      return 'Delivered';
    case 'READ':
      return 'Read';
    case 'FAILED':
      return 'Failed';
    default:
      return status;
  }
}

export function validationLabel(status: string): string {
  switch (status) {
    case 'VALID':
      return 'Valid';
    case 'INVALID':
      return 'Invalid';
    case 'DUPLICATE':
      return 'Duplicate';
    case 'SUPPRESSED':
      return 'Suppressed';
    case 'PENDING':
      return 'Not validated';
    default:
      return status;
  }
}

export function validationTone(status: string): PillTone {
  if (status === 'VALID') return 'ok';
  if (status === 'INVALID') return 'bad';
  if (status === 'DUPLICATE' || status === 'SUPPRESSED') return 'warn';
  return 'neutral';
}

export function deliveryTone(status: string): PillTone {
  if (status === 'DELIVERED' || status === 'READ') return 'ok';
  if (status === 'FAILED') return 'bad';
  if (status === 'SENT') return 'warn';
  return 'neutral';
}

const REASON_LABELS: Record<string, string> = {
  MISSING_PHONE: 'Phone number is missing',
  INVALID_PHONE: 'Not a valid phone number',
  TOO_SHORT: 'Phone number is too short',
  TOO_LONG: 'Phone number is too long',
  INVALID_COUNTRY: 'Country code is not recognised',
  MISSING_VARIABLE: 'A template variable has no value',
  DUPLICATE_IN_UPLOAD: 'Repeated number in this file',
  OPTED_OUT: 'Recipient opted out (suppression list)',
  OWN_BUSINESS_NUMBER: 'This is the business number',
  NO_PLATFORM_OPT_IN: 'No platform opt-in on record',
  NO_CONSENT_RECORD: 'No consent record on file',
};

export function reasonLabel(reason: string | null | undefined): string {
  if (!reason) return '—';
  return REASON_LABELS[reason] ?? reason;
}

// ---------------------------------------------------------------------------------------------- recipient report filters

export const RECIPIENT_FILTER_OPTIONS: Array<{ id: string; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'submitted', label: 'Submitted' },
  { id: 'sent', label: 'Sent' },
  { id: 'delivered', label: 'Delivered' },
  { id: 'read', label: 'Read' },
  { id: 'failed', label: 'Failed' },
  { id: 'pending', label: 'Pending' },
  { id: 'uncertain', label: 'Outcome unknown' },
  { id: 'invalid', label: 'Invalid' },
  { id: 'duplicate', label: 'Duplicates' },
  { id: 'suppressed', label: 'Suppressed' },
];

export type CampaignExportKind =
  | 'complete'
  | 'submitted'
  | 'delivered'
  | 'read'
  | 'failed'
  | 'pending'
  | 'invalid'
  | 'duplicates'
  | 'suppressed'
  | 'uncertain';

export const EXPORT_OPTIONS: Array<{ kind: CampaignExportKind; label: string }> = [
  { kind: 'complete', label: 'Complete report' },
  { kind: 'submitted', label: 'Submitted' },
  { kind: 'delivered', label: 'Delivered' },
  { kind: 'read', label: 'Read' },
  { kind: 'failed', label: 'Failed' },
  { kind: 'pending', label: 'Pending' },
  { kind: 'invalid', label: 'Invalid numbers' },
  { kind: 'duplicates', label: 'Duplicates' },
  { kind: 'suppressed', label: 'Suppressed' },
  { kind: 'uncertain', label: 'Outcome unknown' },
];

// ---------------------------------------------------------------------------------------------- metrics + progress

export function percent(part: number, whole: number): number {
  if (!whole || whole <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((part / whole) * 100)));
}

/** True while the campaign can still change on its own (the page keeps polling). */
export function isCampaignActive(status: string): boolean {
  return status === 'QUEUED' || status === 'PROCESSING';
}

export function isCampaignFinished(status: string): boolean {
  return status === 'COMPLETED' || status === 'CANCELLED';
}

/** Poll faster while work is moving, slower while paused, not at all when finished. */
export function pollIntervalMs(status: string): number | null {
  if (isCampaignActive(status)) return 4000;
  if (status === 'PAUSED') return 15000;
  // Completed and cancelled campaigns still receive delivery receipts for messages WhatsApp already accepted, and a
  // cancelled one can still finish the few sends that were in flight when it was cancelled.
  if (status === 'CANCELLED') return 15000;
  if (status === 'COMPLETED') return 30000;
  return null;
}

export type ProgressSegment = { key: string; label: string; value: number; tone: PillTone };

/** Submission progress: how many eligible recipients the API has already accepted or refused. */
export function submissionProgress(stats: CampaignStats): { done: number; total: number; percent: number } {
  const total = stats.recipients;
  // Everything no longer waiting for the sender. Not submitted + failed + uncertain: `failed` also counts messages WhatsApp
  // accepted and later reported as undelivered, which `submitted` already includes, so that sum overstates progress.
  const done = Math.max(0, Math.min(total, total - stats.queued - stats.processing - (stats.skipped ?? 0)));
  return { done, total, percent: percent(done, total) };
}

export function progressSegments(stats: CampaignStats): ProgressSegment[] {
  return [
    { key: 'queued', label: 'Queued', value: stats.queued + stats.processing, tone: 'neutral' },
    { key: 'submitted', label: 'Submitted', value: stats.submitted, tone: 'warn' },
    { key: 'delivered', label: 'Delivered', value: stats.delivered, tone: 'ok' },
    { key: 'failed', label: 'Failed', value: stats.failed, tone: 'bad' },
    { key: 'uncertain', label: 'Outcome unknown', value: stats.uncertain, tone: 'warn' },
  ];
}

export type CampaignAction = 'pause' | 'resume' | 'cancel' | 'requeue-uncertain' | 'discard';

export function availableActions(campaign: Pick<CampaignSummary, 'status' | 'stats'>): CampaignAction[] {
  const out: CampaignAction[] = [];
  if (campaign.status === 'DRAFT') out.push('discard');
  if (campaign.status === 'QUEUED' || campaign.status === 'PROCESSING') out.push('pause');
  if (campaign.status === 'PAUSED') out.push('resume');
  if (campaign.status === 'QUEUED' || campaign.status === 'PROCESSING' || campaign.status === 'PAUSED') out.push('cancel');
  if (campaign.stats.uncertain > 0 && campaign.status !== 'DRAFT') out.push('requeue-uncertain');
  return out;
}

// ---------------------------------------------------------------------------------------------- wizard rules

export type VariableDraft = { source: VariableSource; column: string; staticValue: string; fallback: string };

export function emptyVariableDraft(): VariableDraft {
  return { source: 'CANDIDATE_NAME', column: '', staticValue: '', fallback: '' };
}

/** Seeds the editor from the stored per-campaign mapping first, then the template defaults. */
export function initialVariableDrafts(
  template: Pick<CampaignTemplate, 'bodyVariableCount' | 'variableMapping'> | null,
  stored: CampaignSummary['columnMapping'],
): Record<number, VariableDraft> {
  const out: Record<number, VariableDraft> = {};
  if (!template) return out;
  for (let i = 1; i <= template.bodyVariableCount; i += 1) {
    const fromCampaign = stored?.variables?.[String(i)];
    const fromTemplate = template.variableMapping.find((v) => v.index === i);
    const src = fromCampaign ?? fromTemplate;
    const source = String(src?.source ?? 'CANDIDATE_NAME').toUpperCase();
    out[i] = {
      source: source === 'COLUMN' || source === 'STATIC' ? source : 'CANDIDATE_NAME',
      column: src?.column ?? '',
      staticValue: src?.staticValue ?? '',
      fallback: src?.fallback ?? '',
    };
  }
  return out;
}

/** Problems with the variable mapping the admin can fix before saving. */
export function variableDraftErrors(
  drafts: Record<number, VariableDraft>,
  columns: string[],
  count: number,
): string[] {
  const errors: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    const draft = drafts[i];
    if (!draft) {
      errors.push(`Choose a value for {{${i}}}.`);
      continue;
    }
    if (draft.source === 'COLUMN' && !columns.includes(draft.column)) errors.push(`Choose a column for {{${i}}}.`);
    if (draft.source === 'STATIC' && !draft.staticValue.trim()) errors.push(`Enter a fixed value for {{${i}}}.`);
  }
  return errors;
}

export function variablesPayload(drafts: Record<number, VariableDraft>): Record<string, VariableSpecInput> {
  const out: Record<string, VariableSpecInput> = {};
  for (const [index, draft] of Object.entries(drafts)) {
    const spec: VariableSpecInput = { source: draft.source };
    if (draft.source === 'COLUMN') spec.column = draft.column;
    if (draft.source === 'STATIC') spec.staticValue = draft.staticValue.trim();
    if (draft.fallback.trim()) spec.fallback = draft.fallback.trim();
    out[index] = spec;
  }
  return out;
}

export type ConfirmGate = { ok: boolean; reasons: string[] };

/**
 * Whether the final "Confirm and send" button may be pressed. The server enforces every one of these again;
 * this only keeps the admin from pressing a button that cannot work.
 */
export function confirmGate(input: {
  detail: CampaignDetail;
  name: string;
  acknowledged: boolean;
  attested: boolean;
}): ConfirmGate {
  const reasons: string[] = [];
  const { campaign, validation, template } = input.detail;
  if (campaign.status !== 'DRAFT') reasons.push('This campaign has already been confirmed.');
  if (!campaign.columnMapping?.phoneColumn) reasons.push('Map the phone number column.');
  if (!template) reasons.push('Select a template.');
  else if (!template.executable) reasons.push(template.blockers[0] ?? 'The selected template cannot be used yet.');
  if (validation.eligible <= 0) reasons.push('There are no eligible recipients.');
  const name = input.name.trim();
  if (name.length < 3 || name.length > 120) reasons.push('Enter a campaign name (3–120 characters).');
  if (validation.needsAttestation && !input.attested) reasons.push('Confirm that you hold opt-in for recipients without a consent record.');
  if (!input.acknowledged) reasons.push('Tick the confirmation box to send.');
  return { ok: reasons.length === 0, reasons };
}

/** A fresh key per confirm attempt series; reuse the same key when retrying the same click. */
export function newIdempotencyKey(): string {
  const cryptoRef = typeof globalThis !== 'undefined' ? (globalThis as { crypto?: Crypto }).crypto : undefined;
  if (cryptoRef?.randomUUID) return cryptoRef.randomUUID();
  const bytes = new Uint8Array(16);
  if (cryptoRef?.getRandomValues) cryptoRef.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function suggestedCampaignName(now = new Date()): string {
  const day = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  return `Hiring alert ${day}`;
}

// ---------------------------------------------------------------------------------------------- upload checks

export const UPLOAD_EXTENSIONS = ['.xlsx', '.xls', '.csv'];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Quick client-side check so an obviously wrong file is not uploaded; the server validates again. */
export function clientFileError(file: { name: string; size: number }, maxBytes: number): string | null {
  const lower = file.name.toLowerCase();
  if (!UPLOAD_EXTENSIONS.some((ext) => lower.endsWith(ext))) return 'Choose an Excel (.xlsx, .xls) or CSV file.';
  if (file.size <= 0) return 'The selected file is empty.';
  if (maxBytes > 0 && file.size > maxBytes) return `The file is larger than the ${formatBytes(maxBytes)} limit.`;
  return null;
}

// ---------------------------------------------------------------------------------------------- formatting

const IST = 'Asia/Kolkata';

export function formatIst(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-IN', {
    timeZone: IST,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatCount(value: number | null | undefined): string {
  return Number(value ?? 0).toLocaleString('en-IN');
}

// ---------------------------------------------------------------------------------------------- authenticated Excel downloads

export type CampaignFileDeps = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  baseUrl: string;
  token: string | null;
  refreshToken?: () => Promise<string | null>;
};

export class CampaignDownloadError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'CampaignDownloadError';
    this.status = status;
  }
}

const NETWORK_MESSAGE = 'Cannot reach CareerBridge right now. Check your connection and try again.';

export function downloadErrorMessage(status?: number, serverMessage?: string | null): string {
  if (status === 401) return 'Your session has expired. Please sign in again.';
  if (status === 403) return 'You do not have permission to download this report.';
  if (status === 404) return 'This report is no longer available.';
  if (status === 429) return 'Too many downloads in a short time. Please wait a minute and try again.';
  if ((status === 400 || status === 422) && serverMessage) return serverMessage;
  return 'Could not download the report. Please try again.';
}

export function fileNameFromDisposition(header: string | null, fallback: string): string {
  const match = header ? /filename\*?=(?:UTF-8'')?"?([^";]+\.xlsx)"?/i.exec(header) : null;
  if (match?.[1]) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }
  return fallback;
}

/** Fetches a streamed .xlsx report with the admin's bearer token. Never throws raw server text. */
export async function fetchCampaignFile(
  path: string,
  fallbackName: string,
  deps: CampaignFileDeps,
): Promise<{ blob: Blob; fileName: string }> {
  if (!deps.baseUrl) throw new CampaignDownloadError(NETWORK_MESSAGE);
  const url = `${deps.baseUrl}${path}`;
  const call = async (token: string | null) => {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/json',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      return await deps.fetch(url, { method: 'GET', headers });
    } catch {
      throw new CampaignDownloadError(NETWORK_MESSAGE);
    }
  };
  let response = await call(deps.token);
  if (response.status === 401 && deps.refreshToken) {
    const fresh = await deps.refreshToken();
    if (fresh) response = await call(fresh);
  }
  if (!response.ok) {
    let serverMessage: string | null = null;
    try {
      const body = (await response.json()) as { error?: { message?: string } };
      serverMessage = typeof body?.error?.message === 'string' ? body.error.message : null;
    } catch {
      serverMessage = null;
    }
    throw new CampaignDownloadError(downloadErrorMessage(response.status, serverMessage), response.status);
  }
  if (!/spreadsheetml/i.test(response.headers.get('content-type') || '')) {
    throw new CampaignDownloadError(downloadErrorMessage(), response.status);
  }
  const blob = await response.blob();
  return { blob, fileName: fileNameFromDisposition(response.headers.get('content-disposition'), fallbackName) };
}

export function campaignDownloadFailureText(err: unknown): string {
  if (err instanceof CampaignDownloadError) return err.message;
  return downloadErrorMessage((err as { status?: number } | null)?.status);
}

// ---------------------------------------------------------------------------------------------- chart helpers

/** Smallest "nice" axis maximum (1, 2, 5 × 10^n) that is >= value; never below 1 so empty charts still draw. */
export function niceMax(value: number): number {
  if (!Number.isFinite(value) || value <= 1) return 1;
  const exp = Math.floor(Math.log10(value));
  const base = 10 ** exp;
  for (const step of [1, 2, 5, 10]) {
    if (step * base >= value) return step * base;
  }
  return 10 * base;
}

/** Indices of x-axis labels to print so they never crowd (always includes the first and last day). */
export function labelIndices(count: number, maxLabels = 8): number[] {
  if (count <= 0) return [];
  if (count <= maxLabels) return Array.from({ length: count }, (_, i) => i);
  const step = Math.ceil((count - 1) / (maxLabels - 1));
  const out: number[] = [];
  for (let i = 0; i < count; i += step) out.push(i);
  if (out[out.length - 1] !== count - 1) out.push(count - 1);
  return out;
}

export function shortDay(day: string): string {
  const [, month, date] = day.split('-');
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const idx = Number(month) - 1;
  return `${Number(date)} ${names[idx] ?? ''}`.trim();
}
