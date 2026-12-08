import { VALIDATION_REASONS, type UnknownNumberPolicy } from './campaign.constants';
import { normalizePhone } from './campaign-phone.util';
import { resolveTemplateParams, type TemplateVariableSpec } from './campaign-template.util';

export type ColumnMappingInput = {
  phoneColumn: string;
  nameColumn?: string | null;
  emailColumn?: string | null;
};

export type SourceRow = {
  id: string;
  rowNumber: number;
  /** Cell values keyed by the (normalised) header. */
  values: Record<string, string>;
};

export type CandidateConsentRecord = {
  candidateId: string;
  /** Candidate.whatsappOptIn */
  optedIn: boolean;
  /** True when the number being messaged is the number the candidate opted in with (Candidate.whatsappNumber). */
  isOptInNumber: boolean;
};

export type ConsentLookups = {
  /** E.164 numbers on the central suppression list. */
  suppressed: ReadonlySet<string>;
  /** Platform candidates found for each E.164 number. */
  candidates: ReadonlyMap<string, CandidateConsentRecord>;
  /** The business sender's own number (E.164), if configured. */
  ownBusinessNumber?: string | null;
};

export type ClassifyContext = {
  defaultCountry: string;
  mapping: ColumnMappingInput;
  policy: UnknownNumberPolicy;
  variableSpecs: TemplateVariableSpec[] | null;
  lookups: ConsentLookups;
  /** E.164 numbers already accepted earlier in this upload. Mutated as rows are classified. */
  seen: Set<string>;
};

export type RowClassification = {
  id: string;
  candidateName: string | null;
  email: string | null;
  rawPhone: string | null;
  phoneE164: string | null;
  validationStatus: 'VALID' | 'INVALID' | 'DUPLICATE' | 'SUPPRESSED';
  validationReason: string | null;
  validationDetail: string | null;
  consentBasis: 'PLATFORM_OPT_IN' | 'ADMIN_ATTESTATION' | null;
  candidateId: string | null;
  templateParams: string[] | null;
};

export type ConsentDecision =
  | { status: 'VALID'; basis: 'PLATFORM_OPT_IN' | 'ADMIN_ATTESTATION'; candidateId: string | null }
  | { status: 'SUPPRESSED'; reason: string; detail: string; candidateId: string | null };

/**
 * Central consent / suppression policy. Missing consent is never treated as consent:
 * - the suppression list and the sender's own number always win;
 * - a platform candidate is eligible only when opted in with this very number;
 * - a number with no platform record is eligible only under the ADMIN_ATTESTATION policy, and then only
 *   because an administrator explicitly attests at confirmation (campaign execution is refused without it).
 */
export function decideConsent(input: {
  e164: string;
  lookups: ConsentLookups;
  policy: UnknownNumberPolicy;
}): ConsentDecision {
  const { e164, lookups, policy } = input;
  if (lookups.suppressed.has(e164)) {
    return { status: 'SUPPRESSED', reason: VALIDATION_REASONS.OPTED_OUT, detail: 'Number is on the opt-out / suppression list.', candidateId: null };
  }
  if (lookups.ownBusinessNumber && lookups.ownBusinessNumber === e164) {
    return { status: 'SUPPRESSED', reason: VALIDATION_REASONS.OWN_BUSINESS_NUMBER, detail: 'Number is the WhatsApp Business sender number.', candidateId: null };
  }
  const candidate = lookups.candidates.get(e164);
  if (candidate) {
    if (candidate.optedIn && candidate.isOptInNumber) {
      return { status: 'VALID', basis: 'PLATFORM_OPT_IN', candidateId: candidate.candidateId };
    }
    return {
      status: 'SUPPRESSED',
      reason: VALIDATION_REASONS.NO_PLATFORM_OPT_IN,
      detail: 'Registered candidate has not opted in to WhatsApp messages on this number.',
      candidateId: candidate.candidateId,
    };
  }
  if (policy === 'ADMIN_ATTESTATION') {
    return { status: 'VALID', basis: 'ADMIN_ATTESTATION', candidateId: null };
  }
  return {
    status: 'SUPPRESSED',
    reason: VALIDATION_REASONS.NO_CONSENT_RECORD,
    detail: 'No consent record exists for this number; campaigns only message numbers with a recorded opt-in.',
    candidateId: null,
  };
}

/** E.164 numbers of the rows in a batch, so the caller can prefetch consent data in one query. */
export function collectPhones(rows: SourceRow[], mapping: ColumnMappingInput, defaultCountry: string): string[] {
  const phones = new Set<string>();
  for (const row of rows) {
    const result = normalizePhone(row.values[mapping.phoneColumn] ?? '', defaultCountry);
    if (result.ok) phones.add(result.e164);
  }
  return [...phones];
}

export function classifyRows(rows: SourceRow[], ctx: ClassifyContext): RowClassification[] {
  return rows.map((row) => classifyRow(row, ctx));
}

export function classifyRow(row: SourceRow, ctx: ClassifyContext): RowClassification {
  const rawPhone = (row.values[ctx.mapping.phoneColumn] ?? '').trim();
  const candidateName = ctx.mapping.nameColumn ? (row.values[ctx.mapping.nameColumn] ?? '').trim() || null : null;
  const email = ctx.mapping.emailColumn ? (row.values[ctx.mapping.emailColumn] ?? '').trim() || null : null;
  const base = {
    id: row.id,
    candidateName,
    email,
    rawPhone: rawPhone || null,
    phoneE164: null as string | null,
    consentBasis: null,
    candidateId: null as string | null,
    templateParams: null as string[] | null,
  };

  const phone = normalizePhone(rawPhone, ctx.defaultCountry);
  if (!phone.ok) {
    return { ...base, validationStatus: 'INVALID', validationReason: phone.reason, validationDetail: phone.detail };
  }
  const e164 = phone.e164;
  if (ctx.seen.has(e164)) {
    return {
      ...base,
      phoneE164: e164,
      validationStatus: 'DUPLICATE',
      validationReason: VALIDATION_REASONS.DUPLICATE_IN_UPLOAD,
      validationDetail: 'This number already appears earlier in the file; only the first occurrence is used.',
    };
  }

  const consent = decideConsent({ e164, lookups: ctx.lookups, policy: ctx.policy });
  if (consent.status === 'SUPPRESSED') {
    ctx.seen.add(e164);
    return {
      ...base,
      phoneE164: e164,
      candidateId: consent.candidateId,
      validationStatus: 'SUPPRESSED',
      validationReason: consent.reason,
      validationDetail: consent.detail,
    };
  }

  let templateParams: string[] | null = null;
  if (ctx.variableSpecs) {
    const resolved = resolveTemplateParams(ctx.variableSpecs, { valuesByHeader: row.values, candidateName });
    if (!resolved.ok) {
      // Not added to `seen`: a later row for the same number with complete data may still be used.
      return {
        ...base,
        phoneE164: e164,
        candidateId: consent.candidateId,
        validationStatus: 'INVALID',
        validationReason: resolved.reason === 'MISSING_VARIABLE' ? VALIDATION_REASONS.MISSING_VARIABLE : resolved.reason,
        validationDetail: resolved.detail,
      };
    }
    templateParams = resolved.params;
  }

  ctx.seen.add(e164);
  return {
    ...base,
    phoneE164: e164,
    candidateId: consent.candidateId,
    consentBasis: consent.basis,
    templateParams,
    validationStatus: 'VALID',
    validationReason: null,
    validationDetail: null,
  };
}

export type ValidationStats = {
  totalRows: number;
  emptyRows: number;
  validUnique: number;
  invalid: number;
  duplicates: number;
  suppressed: number;
  eligible: number;
};

/** Counts per validation status, in the terms the review step displays. */
export function summariseValidation(
  counts: Partial<Record<'VALID' | 'INVALID' | 'DUPLICATE' | 'SUPPRESSED' | 'PENDING', number>>,
  emptyRows: number,
  /** Rows whose phone parsed to a valid number and that are not repeats (any later status). */
  uniqueValidNumbers: number,
): ValidationStats {
  const valid = counts.VALID ?? 0;
  const invalid = counts.INVALID ?? 0;
  const duplicates = counts.DUPLICATE ?? 0;
  const suppressed = counts.SUPPRESSED ?? 0;
  const pending = counts.PENDING ?? 0;
  return {
    totalRows: valid + invalid + duplicates + suppressed + pending,
    emptyRows,
    validUnique: uniqueValidNumbers,
    invalid,
    duplicates,
    suppressed,
    eligible: valid,
  };
}
