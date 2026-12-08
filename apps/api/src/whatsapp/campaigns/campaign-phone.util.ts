import { isSupportedCountry, parsePhoneNumberWithError } from 'libphonenumber-js/mobile';
import type { CountryCode } from 'libphonenumber-js/mobile';
import { DEFAULT_COUNTRY, VALIDATION_REASONS } from './campaign.constants';

export type PhoneNormalization =
  | { ok: true; e164: string; country: string | null }
  | { ok: false; reason: string; detail: string };

/**
 * Cell values arrive as text, numbers (Excel stores 919876543210 as a number, sometimes in exponent form),
 * dates or rich objects. Everything is reduced to a trimmed string.
 */
export function cellToText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    // 9.19876543210E+11 must become 919876543210, not "919876543210000" or "9.1987654321e+11".
    return Number.isInteger(value) ? value.toFixed(0) : String(value);
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text.trim(); // hyperlink cell
    if (Array.isArray(obj.richText)) {
      return obj.richText.map((part) => String((part as { text?: unknown }).text ?? '')).join('').trim();
    }
    if ('result' in obj) return cellToText(obj.result); // formula cell
    if (typeof obj.hyperlink === 'string') return obj.hyperlink.trim();
  }
  return String(value).trim();
}

export function resolveCountry(input: string | null | undefined): CountryCode {
  const code = (input || DEFAULT_COUNTRY).trim().toUpperCase();
  return isSupportedCountry(code) ? (code as CountryCode) : (DEFAULT_COUNTRY as CountryCode);
}

export function isValidCountryCode(input: string): boolean {
  return /^[A-Za-z]{2}$/.test(input) && isSupportedCountry(input.toUpperCase());
}

/**
 * Normalises a phone cell to E.164 ("+919876543210").
 * - Numbers with a leading "+" or "00" are read as international.
 * - Numbers without a country code are read in `defaultCountry`.
 * - Digit strings that already start with a country code (e.g. 919876543210) are recognised when the
 *   default-country reading is not a valid mobile number.
 * Never assumes India: the default country is an explicit, per-campaign setting.
 */
export function normalizePhone(raw: string, defaultCountry: string = DEFAULT_COUNTRY): PhoneNormalization {
  let text = (raw || '').trim();
  if (!text) return { ok: false, reason: VALIDATION_REASONS.MISSING_PHONE, detail: 'Phone number is empty.' };
  // CSV exports of numeric cells: 9.19876543210E+11 -> 919876543210
  if (/^\d+(\.\d+)?e\+?\d+$/i.test(text)) {
    const asNumber = Number(text);
    if (Number.isFinite(asNumber)) text = asNumber.toFixed(0);
  }
  if (/[a-z]/i.test(text)) {
    return { ok: false, reason: VALIDATION_REASONS.INVALID_PHONE, detail: 'Phone number contains letters.' };
  }
  const digitsOnly = text.replace(/[^\d+]/g, '');
  if (!/\d/.test(digitsOnly)) {
    return { ok: false, reason: VALIDATION_REASONS.INVALID_PHONE, detail: 'Phone number has no digits.' };
  }
  const country = resolveCountry(defaultCountry);
  const international = digitsOnly.startsWith('00') ? `+${digitsOnly.slice(2)}` : digitsOnly;
  const attempts: Array<{ value: string; country?: CountryCode }> = international.startsWith('+')
    ? [{ value: international }]
    : [{ value: international, country }, { value: `+${international}` }];

  let firstError: PhoneNormalization | null = null;
  for (const attempt of attempts) {
    try {
      const parsed = parsePhoneNumberWithError(attempt.value, attempt.country);
      if (parsed.isValid()) {
        return { ok: true, e164: parsed.number, country: parsed.country ?? null };
      }
      firstError ??= {
        ok: false,
        reason: VALIDATION_REASONS.INVALID_PHONE,
        detail: `Not a valid mobile number for ${parsed.country ?? attempt.country ?? 'the given country code'}.`,
      };
    } catch (err) {
      const code = (err as { message?: string }).message || '';
      if (code === 'TOO_SHORT') {
        firstError ??= { ok: false, reason: VALIDATION_REASONS.TOO_SHORT, detail: 'Phone number is too short.' };
      } else if (code === 'TOO_LONG') {
        firstError ??= { ok: false, reason: VALIDATION_REASONS.TOO_LONG, detail: 'Phone number is too long.' };
      } else if (code === 'INVALID_COUNTRY') {
        firstError ??= { ok: false, reason: VALIDATION_REASONS.INVALID_COUNTRY, detail: 'Unknown country code.' };
      }
    }
  }
  // The first reading (the campaign's default country, or an explicit +code) gives the most useful message.
  return (
    firstError ?? {
      ok: false,
      reason: VALIDATION_REASONS.INVALID_PHONE,
      detail: 'Not a valid mobile phone number.',
    }
  );
}

/** WhatsApp Cloud API wants the number without "+". */
export function toWaRecipient(e164: string): string {
  return e164.replace(/\D/g, '');
}

/** All stored spellings a platform record might use for one E.164 number (10-digit local, 91…, +91…). */
export function phoneLookupVariants(e164: string, nationalDigitsFor?: string): string[] {
  const digits = e164.replace(/\D/g, '');
  const variants = new Set<string>([e164, digits, `+${digits}`]);
  if (nationalDigitsFor && digits.startsWith(nationalDigitsFor)) variants.add(digits.slice(nationalDigitsFor.length));
  // Platform data historically stores Indian numbers as 10 digits.
  if (digits.startsWith('91') && digits.length === 12) variants.add(digits.slice(2));
  return [...variants];
}

/** "+91 98765 43210" style, never used for matching. */
export function maskPhone(e164: string | null | undefined): string {
  if (!e164) return '';
  return e164.length <= 6 ? e164 : `${e164.slice(0, 3)}${'*'.repeat(Math.max(0, e164.length - 7))}${e164.slice(-4)}`;
}
