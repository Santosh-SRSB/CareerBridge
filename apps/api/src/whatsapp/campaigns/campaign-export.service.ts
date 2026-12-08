import { BadRequestException, Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import type { Response } from 'express';
import ExcelJS from 'exceljs';
import { Prisma } from '../../prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { XLSX_MIME, contentDisposition } from '../../admin/admin-report-export';
import { type ActorContext, writeCampaignAudit } from './campaign-config.service';
import { CampaignsService, type CampaignListQuery } from './campaigns.service';
import { recipientFilterWhere, type RecipientFilter } from './campaign-stats.util';

export const EXPORT_KINDS = ['complete', 'submitted', 'delivered', 'read', 'failed', 'pending', 'invalid', 'duplicates', 'suppressed', 'uncertain'] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

const KIND_FILTER: Record<ExportKind, RecipientFilter | 'submitted_to_api'> = {
  complete: 'all',
  // "Actual submitted" = a Meta message id exists, i.e. the Cloud API accepted the request.
  submitted: 'submitted_to_api',
  delivered: 'delivered',
  read: 'read',
  failed: 'failed',
  pending: 'pending',
  invalid: 'invalid',
  duplicates: 'duplicate',
  suppressed: 'suppressed',
  uncertain: 'uncertain',
};

const KIND_LABEL: Record<ExportKind, string> = {
  complete: 'Complete report',
  submitted: 'Submitted to WhatsApp API',
  delivered: 'Delivered',
  read: 'Read',
  failed: 'Failed',
  pending: 'Pending',
  invalid: 'Invalid numbers',
  duplicates: 'Duplicates',
  suppressed: 'Suppressed',
  uncertain: 'Uncertain outcome',
};

const DB_BATCH = 1000;
const IST_OFFSET_MS = 330 * 60_000;

export function isExportKind(value: string | undefined): value is ExportKind {
  return Boolean(value) && (EXPORT_KINDS as readonly string[]).includes(value as string);
}

/** Spreadsheet apps treat cells beginning with these characters as formulas; phones like +91… are kept intact. */
export function safeCell(value: unknown): string | number | null {
  if (value == null) return null;
  if (typeof value === 'number') return value;
  const text = String(value);
  const formulaLike = /^[=@\t\r]/.test(text) || (/^[+-]/.test(text) && !/^[+-][\d\s()-]*$/.test(text));
  return formulaLike ? `'${text}` : text;
}

/** Timestamps as unambiguous India-time text; null stays blank (nothing is invented). */
export function istTimestamp(value: Date | null | undefined): string | null {
  if (!value) return null;
  return `${new Date(value.getTime() + IST_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ')} IST`;
}

export function exportFileName(parts: Array<string | null | undefined>, now = new Date()): string {
  const day = new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
  const base = parts.filter(Boolean).join('-').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'campaign';
  return `${base}-${day}.xlsx`;
}

type RecipientExportRow = Prisma.WhatsAppCampaignRecipientGetPayload<Record<string, never>>;
type CampaignMeta = { id: string; code: string; name: string | null; templateName: string | null };

const REPORT_COLUMNS: Array<{ header: string; width: number; text?: boolean; value: (r: RecipientExportRow, c: CampaignMeta) => unknown }> = [
  { header: 'Campaign ID', width: 22, value: (_r, c) => c.code },
  { header: 'Campaign Name', width: 28, value: (_r, c) => c.name },
  { header: 'Template Name', width: 34, value: (_r, c) => c.templateName },
  { header: 'Row', width: 7, value: (r) => r.rowNumber },
  { header: 'Candidate Name', width: 26, value: (r) => r.candidateName },
  { header: 'Phone', width: 18, text: true, value: (r) => r.phoneE164 ?? r.rawPhone },
  { header: 'Validation Status', width: 16, value: (r) => r.validationStatus },
  { header: 'Validation Reason', width: 24, value: (r) => r.validationReason },
  { header: 'API Submission Status', width: 20, value: (r) => (r.validationStatus === 'VALID' ? r.submissionStatus : null) },
  { header: 'Actual Message Status', width: 20, value: (r) => (r.validationStatus === 'VALID' ? r.deliveryStatus : null) },
  { header: 'Meta Message ID', width: 52, text: true, value: (r) => r.metaMessageId },
  { header: 'Failure Code', width: 14, text: true, value: (r) => r.failureCode },
  { header: 'Failure Reason', width: 50, value: (r) => r.failureReason ?? r.validationDetail },
  { header: 'Attempts', width: 9, value: (r) => r.attemptCount },
  { header: 'Created At', width: 24, value: (r) => istTimestamp(r.createdAt) },
  { header: 'Submitted At', width: 24, value: (r) => istTimestamp(r.submittedAt) },
  { header: 'Sent At', width: 24, value: (r) => istTimestamp(r.sentAt) },
  { header: 'Delivered At', width: 24, value: (r) => istTimestamp(r.deliveredAt) },
  { header: 'Read At', width: 24, value: (r) => istTimestamp(r.readAt) },
  { header: 'Failed At', width: 24, value: (r) => istTimestamp(r.failedAt) },
];

/**
 * Excel exports generated from persisted rows only. Recipients are read in keyset-paginated batches and
 * written straight to the HTTP response (ExcelJS streaming writer), so memory stays flat for large campaigns.
 */
@Injectable()
export class CampaignExportService {
  private readonly logger = new Logger(CampaignExportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignsService,
  ) {}

  private get maxRows() {
    const configured = Number(process.env.WHATSAPP_CAMPAIGN_EXPORT_MAX_ROWS);
    return Number.isFinite(configured) && configured > 0 ? Math.min(configured, 1_000_000) : 1_000_000;
  }

  private recipientWhere(campaignId: string, kind: ExportKind): Prisma.WhatsAppCampaignRecipientWhereInput {
    const filter = KIND_FILTER[kind];
    if (filter === 'submitted_to_api') return { campaignId, validationStatus: 'VALID', metaMessageId: { not: null } };
    return { AND: [{ campaignId }, recipientFilterWhere(filter)] };
  }

  private beginResponse(res: Response, fileName: string) {
    res.setHeader('Content-Type', XLSX_MIME);
    res.setHeader('Content-Disposition', contentDisposition(fileName));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }

  private async recordExport(actor: ActorContext, campaignId: string | null, kind: string, filters: unknown) {
    return this.prisma.whatsAppCampaignExport.create({
      data: { campaignId, requestedBy: actor.id, kind, filters: (filters ?? undefined) as Prisma.InputJsonValue | undefined },
      select: { id: true },
    });
  }

  private async finishExport(exportId: string, actor: ActorContext, campaignId: string | null, kind: string, result: { rowCount: number; fileName: string } | { error: string }) {
    const ok = 'rowCount' in result;
    await this.prisma.whatsAppCampaignExport
      .update({
        where: { id: exportId },
        data: ok
          ? { status: 'COMPLETED', rowCount: result.rowCount, fileName: result.fileName, completedAt: new Date() }
          : { status: 'FAILED', error: result.error.slice(0, 500), completedAt: new Date() },
      })
      .catch(() => undefined);
    await writeCampaignAudit(this.prisma, actor, {
      action: ok ? 'WHATSAPP_CAMPAIGN_REPORT_DOWNLOADED' : 'WHATSAPP_CAMPAIGN_REPORT_FAILED',
      resourceType: 'WHATSAPP_CAMPAIGN',
      resourceId: campaignId,
      newValue: { kind, exportId, ...(ok ? { rowCount: result.rowCount, fileName: result.fileName } : { error: result.error }) },
    });
  }

  /** Writes header + rows for one campaign (keyset pagination on row_number). */
  private async writeCampaignRows(
    sheet: ExcelJS.Worksheet,
    campaign: CampaignMeta,
    where: Prisma.WhatsAppCampaignRecipientWhereInput,
  ): Promise<number> {
    let cursor = 0;
    let written = 0;
    for (;;) {
      const batch = await this.prisma.whatsAppCampaignRecipient.findMany({
        where: { AND: [where, { rowNumber: { gt: cursor } }] },
        orderBy: { rowNumber: 'asc' },
        take: DB_BATCH,
      });
      if (!batch.length) break;
      for (const r of batch) {
        sheet.addRow(REPORT_COLUMNS.map((c) => safeCell(c.value(r, campaign)))).commit();
        written += 1;
      }
      cursor = batch[batch.length - 1].rowNumber;
      if (batch.length < DB_BATCH) break;
    }
    return written;
  }

  private newStreamingWorkbook(res: Response) {
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true, useSharedStrings: false });
    workbook.creator = 'CareerBridge Admin';
    workbook.created = new Date();
    return workbook;
  }

  private reportSheet(workbook: ExcelJS.stream.xlsx.WorkbookWriter, name: string) {
    const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = REPORT_COLUMNS.map((c) => ({
      header: c.header,
      width: c.width,
      style: c.text ? { numFmt: '@' } : undefined,
    }));
    sheet.getRow(1).font = { bold: true };
    sheet.getRow(1).commit();
    return sheet;
  }

  private abortStream(res: Response, err: unknown) {
    this.logger.error(`Report stream failed: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    // Headers are already out; cutting the connection makes the browser report a failed download rather than a corrupt file.
    res.destroy(err instanceof Error ? err : new Error('export failed'));
  }

  // ---------------------------------------------------------------------------------------- one campaign

  async exportCampaign(actor: ActorContext, campaignId: string, kind: ExportKind, res: Response) {
    const campaign = await this.campaigns.getCampaign(actor, campaignId);
    const where = this.recipientWhere(campaignId, kind);
    const total = await this.prisma.whatsAppCampaignRecipient.count({ where });
    if (total > this.maxRows) {
      throw new UnprocessableEntityException(`This report has ${total} rows, above the ${this.maxRows} row limit of one worksheet.`);
    }
    const fileName = exportFileName([campaign.code, kind]);
    const record = await this.recordExport(actor, campaignId, kind, { kind });
    this.beginResponse(res, fileName);

    const meta: CampaignMeta = { id: campaign.id, code: campaign.code, name: campaign.name, templateName: campaign.templateName };
    try {
      const workbook = this.newStreamingWorkbook(res);
      const sheet = this.reportSheet(workbook, KIND_LABEL[kind].slice(0, 31));
      const rowCount = await this.writeCampaignRows(sheet, meta, where);
      sheet.commit();
      await workbook.commit();
      await this.finishExport(record.id, actor, campaignId, kind, { rowCount, fileName });
    } catch (err) {
      await this.finishExport(record.id, actor, campaignId, kind, { error: err instanceof Error ? err.message : String(err) });
      this.abortStream(res, err);
    }
  }

  /** Per-row validation outcome with the original uploaded columns, so nothing from the file is lost. */
  async exportValidationReport(actor: ActorContext, campaignId: string, res: Response) {
    const campaign = await this.campaigns.getCampaign(actor, campaignId);
    const headers = Array.isArray(campaign.columns) ? (campaign.columns as unknown[]).map(String) : [];
    const fileName = exportFileName([campaign.code, 'validation']);
    const record = await this.recordExport(actor, campaignId, 'validation', null);
    this.beginResponse(res, fileName);
    try {
      const workbook = this.newStreamingWorkbook(res);
      const sheet = workbook.addWorksheet('Validation report', { views: [{ state: 'frozen', ySplit: 1 }] });
      sheet.columns = [
        { header: 'Row', width: 7 },
        { header: 'Status', width: 14 },
        { header: 'Reason', width: 24 },
        { header: 'Detail', width: 60 },
        { header: 'Normalised Phone', width: 18, style: { numFmt: '@' } },
        { header: 'Consent Basis', width: 20 },
        ...headers.map((h) => ({ header: `Uploaded: ${h}`, width: 22, style: { numFmt: '@' } })),
      ];
      sheet.getRow(1).font = { bold: true };
      sheet.getRow(1).commit();
      let cursor = 0;
      let rowCount = 0;
      for (;;) {
        const batch = await this.prisma.whatsAppCampaignRecipient.findMany({
          where: { campaignId, rowNumber: { gt: cursor } },
          orderBy: { rowNumber: 'asc' },
          take: DB_BATCH,
          select: { rowNumber: true, validationStatus: true, validationReason: true, validationDetail: true, phoneE164: true, consentBasis: true, rawData: true },
        });
        if (!batch.length) break;
        for (const r of batch) {
          const raw = (r.rawData ?? {}) as Record<string, unknown>;
          sheet
            .addRow([
              r.rowNumber,
              r.validationStatus,
              safeCell(r.validationReason),
              safeCell(r.validationDetail),
              safeCell(r.phoneE164),
              safeCell(r.consentBasis),
              ...headers.map((h) => safeCell(raw[h] ?? '')),
            ])
            .commit();
          rowCount += 1;
        }
        cursor = batch[batch.length - 1].rowNumber;
        if (batch.length < DB_BATCH) break;
      }
      sheet.commit();
      await workbook.commit();
      await this.finishExport(record.id, actor, campaignId, 'validation', { rowCount, fileName });
    } catch (err) {
      await this.finishExport(record.id, actor, campaignId, 'validation', { error: err instanceof Error ? err.message : String(err) });
      this.abortStream(res, err);
    }
  }

  // ---------------------------------------------------------------------------------------- history (many campaigns)

  /** "Download Filtered Report": every recipient of every campaign matching the history filters, not just a page. */
  async exportFiltered(actor: ActorContext, query: Partial<CampaignListQuery>, kind: ExportKind, res: Response) {
    const campaignWhere = this.campaigns.campaignWhere(actor, query);
    const matching = await this.prisma.whatsAppCampaign.findMany({
      where: campaignWhere,
      orderBy: { createdAt: 'desc' },
      select: { id: true, code: true, name: true, templateName: true },
    });
    if (!matching.length) throw new BadRequestException('No campaigns match the selected filters.');
    const total = await this.prisma.whatsAppCampaignRecipient.count({
      where: { AND: [{ campaignId: { in: matching.map((c) => c.id) } }, recipientFilterWhere(this.filterFor(kind))] },
    });
    if (total > this.maxRows) {
      throw new UnprocessableEntityException(`This report has ${total} rows, above the ${this.maxRows} row limit of one worksheet. Narrow the date range.`);
    }
    const fileName = exportFileName(['careerbridge-campaigns', kind]);
    const record = await this.recordExport(actor, null, `filtered_${kind}`, { ...query, kind, campaigns: matching.length });
    this.beginResponse(res, fileName);
    try {
      const workbook = this.newStreamingWorkbook(res);
      const sheet = this.reportSheet(workbook, KIND_LABEL[kind].slice(0, 31));
      let rowCount = 0;
      for (const campaign of matching) {
        rowCount += await this.writeCampaignRows(sheet, campaign, this.recipientWhere(campaign.id, kind));
      }
      sheet.commit();
      await workbook.commit();
      await this.finishExport(record.id, actor, null, `filtered_${kind}`, { rowCount, fileName });
    } catch (err) {
      await this.finishExport(record.id, actor, null, `filtered_${kind}`, { error: err instanceof Error ? err.message : String(err) });
      this.abortStream(res, err);
    }
  }

  private filterFor(kind: ExportKind): RecipientFilter {
    const f = KIND_FILTER[kind];
    // Only used for the pre-count; "submitted to API" is VALID rows that are not merely queued, which the submitted/sent filters cover.
    return f === 'submitted_to_api' ? 'all' : f;
  }

  // ---------------------------------------------------------------------------------------- sample

  async buildSampleWorkbook(): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'CareerBridge Admin';
    const data = workbook.addWorksheet('Recipients');
    data.columns = [
      { header: 'Candidate Name', width: 28 },
      { header: 'Phone Number', width: 22, style: { numFmt: '@' } },
      { header: 'Email', width: 30 },
    ];
    data.getRow(1).font = { bold: true };
    data.addRow(['Sample Candidate One', '+1 202 555 0101', 'one@example.com']);
    data.addRow(['Sample Candidate Two', '+44 7700 900123', 'two@example.com']);
    data.addRow(['Replace these rows with your recipients', '', '']);
    data.views = [{ state: 'frozen', ySplit: 1 }];

    const help = workbook.addWorksheet('Instructions');
    help.columns = [{ header: 'Guidance', width: 110 }];
    help.getRow(1).font = { bold: true };
    [
      'One recipient per row. Keep the header row. The sample rows use fictional numbers - delete them before uploading.',
      'Phone Number is required. Use the international format with country code, for example +<country code><number>. Spaces, dashes and brackets are fine.',
      'Numbers without a country code are read using the "Default country" you choose in the upload step. Numbers with a + prefix always keep their own country.',
      'Format the phone column as Text so Excel does not turn long numbers into 9.19E+11.',
      'Candidate Name is optional and only used for reports. Email is optional.',
      'Any extra column can be mapped to a template variable (for example {{1}}) in the mapping step.',
      'Accepted files: .xlsx, .xls, .csv. Duplicates, invalid numbers and suppressed (opted-out) numbers are reported, never silently dropped.',
    ].forEach((line) => help.addRow([line]));
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }
}
