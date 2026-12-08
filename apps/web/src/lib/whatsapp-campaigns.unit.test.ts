import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADMIN_NAV_ROLES, canOpenAdminTab } from './admin-portal';
import {
  CampaignDownloadError,
  availableActions,
  buildQuery,
  campaignDownloadFailureText,
  clientFileError,
  confirmGate,
  dateFilterError,
  dateFilterParams,
  downloadErrorMessage,
  emptyVariableDraft,
  fetchCampaignFile,
  fileNameFromDisposition,
  formatBytes,
  initialVariableDrafts,
  isCampaignActive,
  labelIndices,
  newIdempotencyKey,
  niceMax,
  percent,
  pollIntervalMs,
  submissionLabel,
  submissionProgress,
  variableDraftErrors,
  variablesPayload,
  type CampaignDetail,
  type CampaignStats,
  type CampaignTemplate,
} from './whatsapp-campaigns';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const STATS: CampaignStats = { recipients: 10, queued: 2, processing: 1, submitted: 5, sent: 4, delivered: 3, read: 1, failed: 1, uncertain: 1, skipped: 0, pending: 4 };

function template(overrides: Partial<CampaignTemplate> = {}): CampaignTemplate {
  return {
    id: 't1',
    name: 'careerbridge_multiple_opportunities',
    language: 'en',
    category: 'MARKETING',
    status: 'APPROVED',
    statusSource: 'META',
    active: true,
    displayName: null,
    headerText: null,
    bodyText: 'Hi {{1}}',
    footerText: null,
    ctaLabel: null,
    ctaType: 'STATIC_URL',
    ctaUrl: null,
    bodyVariableCount: 1,
    variableMapping: [],
    metaRejectedReason: null,
    lastSyncedAt: null,
    activatedAt: null,
    executable: true,
    blockers: [],
    ...overrides,
  };
}

function detail(overrides: { template?: CampaignTemplate | null; eligible?: number; needsAttestation?: boolean; status?: string; phone?: string | null } = {}): CampaignDetail {
  return {
    campaign: {
      id: 'c1',
      code: 'CMP-1',
      name: null,
      status: (overrides.status ?? 'DRAFT') as CampaignDetail['campaign']['status'],
      template: null,
      createdBy: { id: 'u', label: 'Admin' },
      createdAt: '2026-12-07T00:00:00.000Z',
      confirmedAt: null,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      sourceFileName: 'f.xlsx',
      columns: ['Phone', 'Name'],
      columnMapping: overrides.phone === null ? null : { phoneColumn: overrides.phone ?? 'Phone' },
      defaultCountry: 'IN',
      pausedReason: null,
      lastError: null,
      consentAttested: false,
      totalRows: 10,
      progressPercent: 0,
      stats: STATS,
    },
    validation: {
      totalRows: 10,
      emptyRows: 0,
      validUnique: 9,
      invalid: 1,
      duplicates: 0,
      suppressed: 0,
      eligible: overrides.eligible ?? 9,
      reasons: [],
      consentBasis: [],
      needsAttestation: overrides.needsAttestation ?? false,
    },
    template: overrides.template === undefined ? template() : overrides.template,
    policy: { unknownNumberPolicy: 'REQUIRE_PLATFORM_OPT_IN' },
  };
}

// ----------------------------------------------------------------------------------------------- RBAC / navigation

test('Send is available to Super Admin and Admin, never to Operations', () => {
  assert.equal(canOpenAdminTab('SUPER_ADMIN', 'send'), true);
  assert.equal(canOpenAdminTab('PLATFORM_ADMIN', 'send'), true);
  assert.equal(canOpenAdminTab('PLATFORM_OPERATOR', 'send'), false);
  assert.equal(canOpenAdminTab('CANDIDATE', 'send'), false);
  assert.equal(canOpenAdminTab(null, 'send'), false);
  assert.deepEqual(ADMIN_NAV_ROLES.send, ['SUPER_ADMIN', 'PLATFORM_ADMIN']);
});

// ----------------------------------------------------------------------------------------------- date filters

test('date filters: presets pass through and custom ranges are validated', () => {
  assert.equal(dateFilterError({ preset: 'today', from: '', to: '' }), null);
  assert.deepEqual(dateFilterParams({ preset: 'last7', from: 'x', to: 'y' }), { preset: 'last7' });
  assert.deepEqual(dateFilterParams({ preset: 'custom', from: '2026-12-01', to: '2026-12-07' }), { preset: 'custom', from: '2026-12-01', to: '2026-12-07' });
  assert.match(dateFilterError({ preset: 'custom', from: '', to: '' }) ?? '', /start and an end/);
  assert.match(dateFilterError({ preset: 'custom', from: '2026-12-07', to: '2026-12-01' }) ?? '', /before the start/);
  assert.match(dateFilterError({ preset: 'custom', from: '2025-01-01', to: '2026-12-01' }) ?? '', /366/);
  assert.equal(dateFilterError({ preset: 'custom', from: '2026-12-01', to: '2026-12-01' }), null);
});

test('buildQuery drops empty values and encodes the rest', () => {
  assert.equal(buildQuery({ a: '', b: undefined, c: null, d: false }), '');
  assert.equal(buildQuery({ search: 'a b&c', page: 2, mine: true }), '?search=a+b%26c&page=2&mine=true');
});

// ----------------------------------------------------------------------------------------------- progress + actions

test('progress counts what the sender has finished with (accepted, refused, unknown), never delivery', () => {
  const p = submissionProgress(STATS);
  assert.deepEqual(p, { done: 7, total: 10, percent: 70 });
  assert.equal(submissionProgress({ ...STATS, recipients: 0 }).percent, 0);
  assert.equal(submissionProgress({ ...STATS, recipients: 3 }).done, 0);
  // A message accepted and later reported undelivered is in both `submitted` and `failed`; it must count once.
  const lateFailure = { ...STATS, recipients: 100, queued: 60, processing: 0, submitted: 40, failed: 5, uncertain: 0, delivered: 30 };
  assert.deepEqual(submissionProgress(lateFailure), { done: 40, total: 100, percent: 40 });
  // Cancelled: 36 accepted, 24 never sent. Skipped rows are not "processed".
  const cancelled = { ...STATS, recipients: 60, queued: 0, processing: 0, submitted: 36, delivered: 36, failed: 0, uncertain: 0, skipped: 24 };
  assert.deepEqual(submissionProgress(cancelled), { done: 36, total: 60, percent: 60 });
  assert.equal(percent(1, 3), 33);
  assert.equal(percent(5, 0), 0);
});

test('polling is fast while sending, slow once finished or cancelled (receipts and in-flight sends still land), off for drafts', () => {
  assert.equal(pollIntervalMs('PROCESSING'), 4000);
  assert.equal(pollIntervalMs('QUEUED'), 4000);
  assert.ok((pollIntervalMs('PAUSED') ?? 0) > 4000);
  assert.ok(pollIntervalMs('COMPLETED') !== null, 'late delivery receipts keep arriving after completion');
  assert.equal(pollIntervalMs('CANCELLED'), 15000);
  assert.equal(pollIntervalMs('DRAFT'), null);
  assert.equal(isCampaignActive('PROCESSING'), true);
  assert.equal(isCampaignActive('PAUSED'), false);
});

test('available actions follow the campaign state', () => {
  const base = { stats: { ...STATS, uncertain: 0 } };
  assert.deepEqual(availableActions({ ...base, status: 'DRAFT' }), ['discard']);
  assert.deepEqual(availableActions({ ...base, status: 'PROCESSING' }), ['pause', 'cancel']);
  assert.deepEqual(availableActions({ ...base, status: 'PAUSED' }), ['resume', 'cancel']);
  assert.deepEqual(availableActions({ ...base, status: 'COMPLETED' }), []);
  assert.deepEqual(availableActions({ stats: STATS, status: 'COMPLETED' }), ['requeue-uncertain']);
  assert.deepEqual(availableActions({ ...base, status: 'CANCELLED' }), []);
});

test('API acceptance is labelled as acceptance, not delivery', () => {
  assert.equal(submissionLabel('SUBMITTED'), 'Accepted by WhatsApp API');
  assert.equal(submissionLabel('UNCERTAIN'), 'Outcome unknown');
});

// ----------------------------------------------------------------------------------------------- confirm gate

test('confirm is blocked until every requirement is met', () => {
  const ok = confirmGate({ detail: detail(), name: 'Hiring alert', acknowledged: true, attested: false });
  assert.deepEqual(ok, { ok: true, reasons: [] });

  const pending = confirmGate({
    detail: detail({ template: template({ status: 'PENDING_REVIEW', active: false, executable: false, blockers: ['Template is pending review on Meta and cannot be sent until it is approved.'] }) }),
    name: 'Hiring alert',
    acknowledged: true,
    attested: false,
  });
  assert.equal(pending.ok, false);
  assert.match(pending.reasons.join(' '), /pending review/);

  assert.equal(confirmGate({ detail: detail({ template: null }), name: 'Hiring alert', acknowledged: true, attested: false }).ok, false);
  assert.equal(confirmGate({ detail: detail({ phone: null }), name: 'Hiring alert', acknowledged: true, attested: false }).ok, false);
  assert.equal(confirmGate({ detail: detail({ eligible: 0 }), name: 'Hiring alert', acknowledged: true, attested: false }).ok, false);
  assert.equal(confirmGate({ detail: detail(), name: 'ab', acknowledged: true, attested: false }).ok, false);
  assert.equal(confirmGate({ detail: detail(), name: 'Hiring alert', acknowledged: false, attested: false }).ok, false);
  assert.equal(confirmGate({ detail: detail({ status: 'QUEUED' }), name: 'Hiring alert', acknowledged: true, attested: false }).ok, false);
});

test('missing consent is never treated as consent: attestation is required when the server asks for it', () => {
  const needs = detail({ needsAttestation: true });
  const without = confirmGate({ detail: needs, name: 'Hiring alert', acknowledged: true, attested: false });
  assert.equal(without.ok, false);
  assert.match(without.reasons.join(' '), /opt-in/);
  assert.equal(confirmGate({ detail: needs, name: 'Hiring alert', acknowledged: true, attested: true }).ok, true);
});

test('idempotency keys are unique and long enough for the API', () => {
  const a = newIdempotencyKey();
  const b = newIdempotencyKey();
  assert.notEqual(a, b);
  assert.ok(a.length >= 8 && a.length <= 128);
});

// ----------------------------------------------------------------------------------------------- variable mapping

test('variable drafts seed from the campaign first, then the template defaults', () => {
  const t = template({ bodyVariableCount: 2, variableMapping: [{ index: 1, source: 'CANDIDATE_NAME' }, { index: 2, source: 'STATIC', staticValue: 'Hello' }] });
  const drafts = initialVariableDrafts(t, { variables: { '1': { source: 'column', column: 'Name' } } });
  assert.equal(drafts[1]!.source, 'COLUMN');
  assert.equal(drafts[1]!.column, 'Name');
  assert.equal(drafts[2]!.source, 'STATIC');
  assert.equal(drafts[2]!.staticValue, 'Hello');
  assert.deepEqual(initialVariableDrafts(null, null), {});
  assert.deepEqual(initialVariableDrafts(template({ bodyVariableCount: 0 }), null), {});
});

test('variable validation catches missing columns and empty fixed text', () => {
  const columns = ['Phone', 'Name'];
  assert.deepEqual(variableDraftErrors({ 1: { ...emptyVariableDraft() } }, columns, 1), []);
  assert.match(variableDraftErrors({ 1: { ...emptyVariableDraft(), source: 'COLUMN', column: 'Nope' } }, columns, 1)[0] ?? '', /column for \{\{1\}\}/);
  assert.match(variableDraftErrors({ 1: { ...emptyVariableDraft(), source: 'STATIC', staticValue: '  ' } }, columns, 1)[0] ?? '', /fixed value/);
  assert.match(variableDraftErrors({}, columns, 1)[0] ?? '', /\{\{1\}\}/);
});

test('variable payload sends only what the chosen source needs', () => {
  const payload = variablesPayload({
    1: { source: 'COLUMN', column: 'Name', staticValue: 'ignored', fallback: ' there ' },
    2: { source: 'STATIC', column: 'ignored', staticValue: ' Hi ', fallback: '' },
    3: { source: 'CANDIDATE_NAME', column: '', staticValue: '', fallback: '' },
  });
  assert.deepEqual(payload, {
    '1': { source: 'COLUMN', column: 'Name', fallback: 'there' },
    '2': { source: 'STATIC', staticValue: 'Hi' },
    '3': { source: 'CANDIDATE_NAME' },
  });
});

// ----------------------------------------------------------------------------------------------- upload checks

test('client file checks reject wrong types, empty and oversized files', () => {
  assert.equal(clientFileError({ name: 'list.XLSX', size: 10 }, 1000), null);
  assert.equal(clientFileError({ name: 'list.csv', size: 10 }, 1000), null);
  assert.match(clientFileError({ name: 'list.pdf', size: 10 }, 1000) ?? '', /Excel/);
  assert.match(clientFileError({ name: 'list.xlsx', size: 0 }, 1000) ?? '', /empty/);
  assert.match(clientFileError({ name: 'list.xlsx', size: 5000 }, 1000) ?? '', /larger/);
  assert.equal(formatBytes(2048), '2.0 KB');
});

// ----------------------------------------------------------------------------------------------- chart helpers

test('chart axis helpers', () => {
  assert.equal(niceMax(0), 1);
  assert.equal(niceMax(7), 10);
  assert.equal(niceMax(120), 200);
  assert.equal(niceMax(1000), 1000);
  assert.deepEqual(labelIndices(3), [0, 1, 2]);
  const many = labelIndices(30);
  assert.equal(many[0], 0);
  assert.equal(many[many.length - 1], 29);
  assert.ok(many.length <= 9);
});

// ----------------------------------------------------------------------------------------------- downloads

function xlsxResponse(name = 'report.xlsx') {
  return new Response(new Uint8Array([0x50, 0x4b, 3, 4]), {
    status: 200,
    headers: { 'content-type': XLSX, 'content-disposition': `attachment; filename="${name}"; filename*=UTF-8''${name}` },
  });
}

function jsonError(status: number, message: string) {
  return new Response(JSON.stringify({ success: false, error: { code: 'E', message } }), { status, headers: { 'content-type': 'application/json' } });
}

test('file name comes from Content-Disposition with a safe fallback', () => {
  assert.equal(fileNameFromDisposition('attachment; filename="a b.xlsx"', 'x.xlsx'), 'a b.xlsx');
  assert.equal(fileNameFromDisposition(null, 'x.xlsx'), 'x.xlsx');
  assert.equal(fileNameFromDisposition('attachment; filename="notes.txt"', 'x.xlsx'), 'x.xlsx');
});

test('download sends the bearer token and returns the streamed workbook', async () => {
  const calls: Array<{ url: string; auth: string | undefined }> = [];
  const result = await fetchCampaignFile('/admin/whatsapp-campaigns/export?kind=complete', 'fallback.xlsx', {
    baseUrl: 'https://api.example/api/v1',
    token: 'tok',
    fetch: async (url, init) => {
      calls.push({ url, auth: (init.headers as Record<string, string>).Authorization });
      return xlsxResponse('campaign-complete.xlsx');
    },
  });
  assert.equal(result.fileName, 'campaign-complete.xlsx');
  assert.equal(result.blob.size, 4);
  assert.deepEqual(calls, [{ url: 'https://api.example/api/v1/admin/whatsapp-campaigns/export?kind=complete', auth: 'Bearer tok' }]);
});

test('download refreshes the session once on 401', async () => {
  let n = 0;
  const seen: Array<string | undefined> = [];
  const result = await fetchCampaignFile('/x', 'f.xlsx', {
    baseUrl: 'https://api.example',
    token: 'old',
    refreshToken: async () => 'new',
    fetch: async (_url, init) => {
      seen.push((init.headers as Record<string, string>).Authorization);
      n += 1;
      return n === 1 ? jsonError(401, 'expired') : xlsxResponse();
    },
  });
  assert.equal(result.blob.size, 4);
  assert.deepEqual(seen, ['Bearer old', 'Bearer new']);
});

test('download errors never expose raw server text except explicit validation messages', async () => {
  const deps = (res: () => Response) => ({ baseUrl: 'https://api.example', token: 't', fetch: async () => res() });
  await assert.rejects(fetchCampaignFile('/x', 'f', deps(() => jsonError(500, 'PrismaClientKnownRequestError at db.ts:42'))), (err: Error) => {
    assert.ok(err instanceof CampaignDownloadError);
    assert.equal(err.message, 'Could not download the report. Please try again.');
    return true;
  });
  await assert.rejects(fetchCampaignFile('/x', 'f', deps(() => jsonError(403, 'nope'))), /permission/);
  await assert.rejects(fetchCampaignFile('/x', 'f', deps(() => jsonError(429, 'slow'))), /Too many/);
  await assert.rejects(fetchCampaignFile('/x', 'f', deps(() => jsonError(422, 'This report has more than 500000 rows.'))), /500000 rows/);
  await assert.rejects(
    fetchCampaignFile('/x', 'f', deps(() => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }))),
    /Could not download/,
  );
  await assert.rejects(
    fetchCampaignFile('/x', 'f', { baseUrl: 'https://api.example', token: null, fetch: async () => { throw new Error('socket hang up'); } }),
    /Cannot reach CareerBridge/,
  );
  await assert.rejects(fetchCampaignFile('/x', 'f', { baseUrl: '', token: null, fetch: async () => xlsxResponse() }), /Cannot reach/);
});

test('failure text helper', () => {
  assert.equal(campaignDownloadFailureText(new CampaignDownloadError('custom')), 'custom');
  assert.equal(campaignDownloadFailureText({ status: 401 }), downloadErrorMessage(401));
  assert.match(campaignDownloadFailureText(new Error('boom')), /Could not download/);
});
