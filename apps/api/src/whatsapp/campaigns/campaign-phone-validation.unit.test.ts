import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cellToText, isValidCountryCode, maskPhone, normalizePhone, toWaRecipient } from './campaign-phone.util';
import {
  classifyRows,
  collectPhones,
  decideConsent,
  summariseValidation,
  type ClassifyContext,
  type ConsentLookups,
  type SourceRow,
} from './campaign-validation.util';

const emptyLookups = (over: Partial<ConsentLookups> = {}): ConsentLookups => ({
  suppressed: new Set(),
  candidates: new Map(),
  ownBusinessNumber: null,
  ...over,
});

const ctx = (over: Partial<ClassifyContext> = {}): ClassifyContext => ({
  defaultCountry: 'IN',
  mapping: { phoneColumn: 'Phone', nameColumn: 'Name' },
  policy: 'ADMIN_ATTESTATION',
  variableSpecs: null,
  lookups: emptyLookups(),
  seen: new Set(),
  ...over,
});

const row = (n: number, values: Record<string, string>): SourceRow => ({ id: `r${n}`, rowNumber: n, values });

describe('phone normalisation (multi-country, E.164)', () => {
  it('normalises national and international formats', () => {
    for (const [input, expected] of [
      ['98765 43210', '+919876543210'],
      ['+91 98765-43210', '+919876543210'],
      ['(+91) 9876543210', '+919876543210'],
      ['0091 9876543210', '+919876543210'],
      ['+1 202 555 0143', '+12025550143'],
      ['+44 7911 123456', '+447911123456'],
      ['+971 50 123 4567', '+971501234567'],
      ['9.1987654321E11', '+919876543210'],
    ] as const) {
      const result = normalizePhone(input, 'IN');
      assert.equal(result.ok && result.e164, expected, input);
    }
  });

  it('does not assume India: the default country is configurable and "+" always wins', () => {
    assert.equal((normalizePhone('2025550143', 'US') as any).e164, '+12025550143');
    assert.equal((normalizePhone('+447911123456', 'US') as any).e164, '+447911123456');
    assert.equal(isValidCountryCode('gb'), true);
    assert.equal(isValidCountryCode('ZZ'), false);
  });

  it('rejects missing, short, long, alphabetic and non-mobile values with a reason', () => {
    for (const input of ['', '   ', '12345', 'abc', '1234567890123456789', '+91 12345 67890']) {
      const result = normalizePhone(input, 'IN');
      assert.equal(result.ok, false, input);
      assert.ok(!result.ok && result.reason && result.detail);
    }
    assert.equal((normalizePhone('', 'IN') as any).reason, 'MISSING_PHONE');
  });

  it('formats for the Cloud API (digits only) and masks for logs', () => {
    assert.equal(toWaRecipient('+919876543210'), '919876543210');
    assert.equal(maskPhone('+919876543210'), '+91******3210');
  });

  it('reads spreadsheet cell types as text without losing digits', () => {
    assert.equal(cellToText(919876543210), '919876543210');
    assert.equal(cellToText('  +91 98765 43210 '), '+91 98765 43210');
    assert.equal(cellToText(null), '');
  });
});

describe('row classification and de-duplication', () => {
  it('classifies each row exactly once and never drops any', () => {
    const rows = [
      row(2, { Phone: '98765 43210', Name: 'Asha' }),
      row(3, { Phone: '+91 98765-43210', Name: 'Asha duplicate' }),
      row(4, { Phone: '+1 202 555 0143', Name: 'Bob' }),
      row(5, { Phone: '12345', Name: 'Short' }),
      row(6, { Phone: '', Name: 'Missing' }),
    ];
    const out = classifyRows(rows, ctx());
    assert.equal(out.length, rows.length);
    assert.deepEqual(
      out.map((r) => r.validationStatus),
      ['VALID', 'DUPLICATE', 'VALID', 'INVALID', 'INVALID'],
    );
    assert.equal(out[1]!.phoneE164, '+919876543210');
    assert.equal(out[1]!.validationReason, 'DUPLICATE_IN_UPLOAD');
    assert.equal(out[4]!.validationReason, 'MISSING_PHONE');
    assert.equal(out[0]!.consentBasis, 'ADMIN_ATTESTATION');
  });

  it('keeps the first occurrence only, and a row missing variables does not claim the number', () => {
    const specs = [{ index: 1, source: 'COLUMN' as const, column: 'City' }];
    const out = classifyRows(
      [row(2, { Phone: '9876543210', City: '' }), row(3, { Phone: '9876543210', City: 'Pune' })],
      ctx({ variableSpecs: specs }),
    );
    assert.equal(out[0]!.validationStatus, 'INVALID');
    assert.equal(out[0]!.validationReason, 'MISSING_VARIABLE');
    assert.equal(out[1]!.validationStatus, 'VALID');
    assert.deepEqual(out[1]!.templateParams, ['Pune']);
  });

  it('collects normalised numbers for one bulk lookup', () => {
    const phones = collectPhones([row(2, { Phone: '9876543210' }), row(3, { Phone: '+919876543210' }), row(4, { Phone: 'x' })], { phoneColumn: 'Phone' }, 'IN');
    assert.deepEqual(phones, ['+919876543210']);
  });

  it('summarises totals, eligible, suppressed and duplicates', () => {
    const stats = summariseValidation({ VALID: 6, INVALID: 2, DUPLICATE: 1, SUPPRESSED: 1 }, 3, 7);
    assert.equal(stats.totalRows, 10);
    assert.equal(stats.invalid, 2);
    assert.equal(stats.duplicates, 1);
    assert.equal(stats.suppressed, 1);
    assert.equal(stats.eligible, 6);
    assert.equal(stats.emptyRows, 3);
  });
});

describe('central consent policy (a missing consent record is never consent)', () => {
  const e164 = '+919876543210';

  it('suppression list and the business number always win', () => {
    assert.equal(decideConsent({ e164, policy: 'ADMIN_ATTESTATION', lookups: emptyLookups({ suppressed: new Set([e164]) }) }).status, 'SUPPRESSED');
    const own = decideConsent({ e164, policy: 'ADMIN_ATTESTATION', lookups: emptyLookups({ ownBusinessNumber: e164 }) });
    assert.equal(own.status, 'SUPPRESSED');
  });

  it('default policy refuses numbers with no consent record', () => {
    const decision = decideConsent({ e164, policy: 'REQUIRE_PLATFORM_OPT_IN', lookups: emptyLookups() });
    assert.equal(decision.status, 'SUPPRESSED');
    assert.equal((decision as any).reason, 'NO_CONSENT_RECORD');
  });

  it('platform candidates must have opted in on this very number', () => {
    const candidates = (optedIn: boolean, isOptInNumber: boolean) =>
      emptyLookups({ candidates: new Map([[e164, { candidateId: 'c1', optedIn, isOptInNumber }]]) });
    assert.deepEqual(decideConsent({ e164, policy: 'REQUIRE_PLATFORM_OPT_IN', lookups: candidates(true, true) }), { status: 'VALID', basis: 'PLATFORM_OPT_IN', candidateId: 'c1' });
    assert.equal(decideConsent({ e164, policy: 'ADMIN_ATTESTATION', lookups: candidates(false, true) }).status, 'SUPPRESSED');
    assert.equal(decideConsent({ e164, policy: 'ADMIN_ATTESTATION', lookups: candidates(true, false) }).status, 'SUPPRESSED');
  });

  it('attestation policy marks unknown numbers as needing the admin attestation', () => {
    const decision = decideConsent({ e164, policy: 'ADMIN_ATTESTATION', lookups: emptyLookups() });
    assert.deepEqual(decision, { status: 'VALID', basis: 'ADMIN_ATTESTATION', candidateId: null });
  });

  it('classification reports suppressed rows instead of discarding them', () => {
    const out = classifyRows([row(2, { Phone: '9876543210' })], ctx({ policy: 'REQUIRE_PLATFORM_OPT_IN' }));
    assert.equal(out[0]!.validationStatus, 'SUPPRESSED');
    assert.equal(out[0]!.phoneE164, '+919876543210');
  });
});
