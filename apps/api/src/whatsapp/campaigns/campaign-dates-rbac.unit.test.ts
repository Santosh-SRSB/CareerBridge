import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { DateRangeError, daysInRange, istDayKey, resolveDateRange, startOfIstDay } from './campaign-dates.util';
import { campaignProgressPercent, isRecipientFilter, recipientFilterWhere, recipientSearchWhere, shapeStats } from './campaign-stats.util';
import { CampaignsController } from './campaigns.controller';
import { CampaignExportService, exportFileName, isExportKind, istTimestamp, safeCell } from './campaign-export.service';

// 2026-12-07 15:30 IST
const NOW = new Date('2026-12-07T10:00:00Z');

describe('date filters (India time, half-open ranges)', () => {
  it('resolves the presets', () => {
    const today = resolveDateRange('today', {}, NOW)!;
    assert.equal(istDayKey(today.from), '2026-12-07');
    assert.equal(today.to.getTime() - today.from.getTime(), 86_400_000);
    assert.equal(istDayKey(resolveDateRange('yesterday', {}, NOW)!.from), '2026-12-06');
    assert.equal(istDayKey(resolveDateRange('last7', {}, NOW)!.from), '2026-12-01');
    assert.equal(istDayKey(resolveDateRange('last30', {}, NOW)!.from), '2026-11-08');
    assert.equal(istDayKey(resolveDateRange('this_month', {}, NOW)!.from), '2026-12-01');
    assert.equal(resolveDateRange(undefined, {}, NOW), null);
  });

  it('uses the IST day boundary, not UTC', () => {
    // 20:00 UTC on the 6th is already the 7th in India.
    assert.equal(istDayKey(new Date('2026-12-06T20:00:00Z')), '2026-12-07');
    assert.equal(startOfIstDay(new Date('2026-12-06T20:00:00Z')).toISOString(), '2026-12-06T18:30:00.000Z');
  });

  it('handles custom ranges and rejects invalid ones', () => {
    const range = resolveDateRange('custom', { from: '2026-12-01', to: '2026-12-03' }, NOW)!;
    assert.deepEqual(daysInRange(range), ['2026-12-01', '2026-12-02', '2026-12-03']);
    assert.throws(() => resolveDateRange('custom', { from: '2026-12-05', to: '2026-12-01' }, NOW), DateRangeError);
    assert.throws(() => resolveDateRange('custom', { from: '2026-02-30', to: '2026-03-01' }, NOW), DateRangeError);
    assert.throws(() => resolveDateRange('custom', { from: '2026-12-01' }, NOW), DateRangeError);
    assert.throws(() => resolveDateRange('custom', { from: '2024-01-01', to: '2026-12-01' }, NOW), DateRangeError);
    assert.throws(() => resolveDateRange('forever', {}, NOW), DateRangeError);
  });
});

describe('metrics and recipient filters', () => {
  it('shapes persisted counts and derives progress', () => {
    const stats = shapeStats({ recipients: '10', queued: 2, processing: 1, submitted: 7, delivered: 4, read: 1, failed: 1, pending: 5 });
    assert.equal(stats.recipients, 10);
    assert.equal(stats.sent, 0);
    assert.equal(campaignProgressPercent(stats), 70);
    assert.equal(campaignProgressPercent(shapeStats(null)), 0);
  });

  it('maps every report filter to a persisted-state predicate', () => {
    assert.deepEqual(recipientFilterWhere('delivered'), { validationStatus: 'VALID', deliveryStatus: { in: ['DELIVERED', 'READ'] } });
    assert.deepEqual(recipientFilterWhere('read'), { validationStatus: 'VALID', deliveryStatus: 'READ' });
    assert.deepEqual(recipientFilterWhere('submitted'), { validationStatus: 'VALID', submissionStatus: 'SUBMITTED' });
    assert.deepEqual(recipientFilterWhere('failed').OR, [{ submissionStatus: 'FAILED' }, { deliveryStatus: 'FAILED' }]);
    assert.deepEqual(recipientFilterWhere('pending').deliveryStatus, { in: ['NONE', 'SENT'] });
    assert.deepEqual(recipientFilterWhere('invalid'), { validationStatus: 'INVALID' });
    assert.deepEqual(recipientFilterWhere('all'), {});
    assert.equal(isRecipientFilter('delivered'), true);
    assert.equal(isRecipientFilter('hacked'), false);
  });

  it('searches by name, phone digits and message id', () => {
    assert.equal(recipientSearchWhere('   '), null);
    const where = JSON.stringify(recipientSearchWhere('+91 98765'));
    assert.match(where, /candidateName/);
    assert.match(where, /phoneE164/);
    assert.match(where, /metaMessageId/);
  });
});

describe('report helpers', () => {
  it('neutralises spreadsheet formulas but keeps phone numbers intact', () => {
    assert.equal(safeCell('=HYPERLINK("x")'), `'=HYPERLINK("x")`);
    assert.equal(safeCell('@cmd'), "'@cmd");
    assert.equal(safeCell('+919876543210'), '+919876543210');
    assert.equal(safeCell('+cmd|calc'), "'+cmd|calc");
    assert.equal(safeCell(null), null);
  });

  it('prints real timestamps in IST and leaves missing ones blank', () => {
    assert.equal(istTimestamp(new Date('2026-12-07T10:00:00Z')), '2026-12-07 15:30:00 IST');
    assert.equal(istTimestamp(null), null);
  });

  it('builds safe file names and validates report kinds', () => {
    assert.equal(exportFileName(['CMP-20261207-ABC', 'failed'], NOW), 'CMP-20261207-ABC-failed-2026-12-07.xlsx');
    assert.match(exportFileName(['../../etc/passwd'], NOW), /^[A-Za-z0-9._-]+\.xlsx$/);
    for (const kind of ['complete', 'submitted', 'delivered', 'failed', 'pending', 'invalid', 'duplicates', 'suppressed']) assert.equal(isExportKind(kind), true, kind);
    assert.equal(isExportKind('everything'), false);
  });

  it('produces a sample workbook with an instructions sheet', async () => {
    const ExcelJS = (await import('exceljs')).default;
    const service = new CampaignExportService({} as any, {} as any);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await service.buildSampleWorkbook());
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Recipients', 'Instructions']);
    assert.equal((wb.worksheets[0]!.getRow(1).values as string[])[1], 'Candidate Name');
  });
});

describe('RBAC on the campaign API', () => {
  const rolesOf = (method: string) => {
    const handler = (CampaignsController.prototype as any)[method];
    return (Reflect.getMetadata(ROLES_KEY, handler) as string[] | undefined) ?? (Reflect.getMetadata(ROLES_KEY, CampaignsController) as string[]);
  };

  it('admin and super admin may run campaigns; nobody else is allowed by default', () => {
    const classRoles = Reflect.getMetadata(ROLES_KEY, CampaignsController) as string[];
    assert.deepEqual([...classRoles].sort(), ['PLATFORM_ADMIN', 'SUPER_ADMIN']);
    for (const method of ['overview', 'list', 'upload', 'configure', 'confirm', 'recipients', 'exportCampaign', 'exportFiltered', 'validationReport', 'listTemplates', 'sampleFile']) {
      assert.deepEqual([...rolesOf(method)].sort(), ['PLATFORM_ADMIN', 'SUPER_ADMIN'], method);
    }
    assert.ok(!classRoles.includes('CANDIDATE') && !classRoles.includes('EMPLOYER'));
  });

  it('template activation, messaging configuration, suppression list and operations are Super Admin only', () => {
    for (const method of [
      'createTemplate',
      'updateTemplate',
      'syncTemplate',
      'activateTemplate',
      'deactivateTemplate',
      'getSettings',
      'updateSettings',
      'operations',
      'recover',
      'suppressions',
      'addSuppression',
      'removeSuppression',
    ]) {
      assert.deepEqual(rolesOf(method), ['SUPER_ADMIN'], method);
    }
  });

  it('the controller sits behind the roles guard', () => {
    const guards = Reflect.getMetadata('__guards__', CampaignsController) as unknown[];
    assert.ok(guards?.some((g: any) => g?.name === 'RolesGuard'));
  });
});
