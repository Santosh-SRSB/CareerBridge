import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Prisma } from '../../prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CloudTasksService } from '../../common/tasks/cloud-tasks.service';
import { CAMPAIGN_TASK_TYPES } from './campaign.constants';
import { CampaignConfigService, type ActorContext, writeCampaignAudit } from './campaign-config.service';
import { CampaignConsentService } from './campaign-consent.service';
import { CampaignTemplatesService } from './campaign-templates.service';
import { CampaignWorkerService } from './campaign-worker.service';
import { CampaignFileError, fileLimitsFromEnv, parseCampaignFile, suggestColumnMapping } from './campaign-file.util';
import { isValidCountryCode } from './campaign-phone.util';
import {
  EMPTY_STATS,
  RECIPIENT_STATS_SQL,
  campaignProgressPercent,
  recipientFilterWhere,
  recipientSearchWhere,
  shapeStats,
  type RecipientFilter,
  type RecipientStats,
} from './campaign-stats.util';
import {
  effectiveVariableSpecs,
  renderTemplatePreview,
  type TemplateRecord,
  type TemplateVariableSpec,
} from './campaign-template.util';
import {
  classifyRows,
  collectPhones,
  summariseValidation,
  type ClassifyContext,
  type ColumnMappingInput,
  type RowClassification,
  type SourceRow,
} from './campaign-validation.util';
import { DateRangeError, daysInRange, istDayKey, resolveDateRange, type DateRange } from './campaign-dates.util';

const INSERT_CHUNK = 1000;
const VALIDATE_BATCH = 1000;

export type CampaignConfigureInput = {
  phoneColumn?: string;
  nameColumn?: string | null;
  emailColumn?: string | null;
  defaultCountry?: string;
  templateId?: string | null;
  variables?: Record<string, { source: string; column?: string; staticValue?: string; fallback?: string }> | null;
};

export type CampaignListQuery = {
  preset?: string;
  from?: string;
  to?: string;
  status?: string;
  search?: string;
  page: number;
  pageSize: number;
  /** SUPER_ADMIN only: restrict to the caller's own campaigns. */
  mine?: boolean;
};

type CampaignRow = Prisma.WhatsAppCampaignGetPayload<{ include: { template: true } }>;

function isSuperAdmin(actor: ActorContext) {
  return actor.role === 'SUPER_ADMIN';
}

function generateCode(now = new Date()) {
  const day = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `CMP-${day}-${randomBytes(3).toString('hex').toUpperCase()}`;
}

function isUniqueViolation(err: unknown) {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'P2002');
}

/** The slice of the persisted mapping the validator needs. */
function readMapping(campaign: { columnMapping: Prisma.JsonValue | null }) {
  const raw = (campaign.columnMapping ?? {}) as Record<string, unknown>;
  return {
    phoneColumn: typeof raw.phoneColumn === 'string' ? raw.phoneColumn : null,
    nameColumn: typeof raw.nameColumn === 'string' ? raw.nameColumn : null,
    emailColumn: typeof raw.emailColumn === 'string' ? raw.emailColumn : null,
    variables: (raw.variables && typeof raw.variables === 'object' ? raw.variables : {}) as Record<string, unknown>,
  };
}

@Injectable()
export class CampaignsService {
  private readonly logger = new Logger(CampaignsService.name);
  /** Prevents two validation passes over the same campaign running in one process (double clicks). */
  private readonly validating = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: CampaignConfigService,
    private readonly consent: CampaignConsentService,
    private readonly templates: CampaignTemplatesService,
    private readonly worker: CampaignWorkerService,
    private readonly cloudTasks: CloudTasksService,
  ) {}

  // ---------------------------------------------------------------------------------------------- access

  assertAccess(actor: ActorContext, campaign: { createdById: string }) {
    if (isSuperAdmin(actor)) return;
    if (campaign.createdById !== actor.id) throw new ForbiddenException('You do not have access to this campaign.');
  }

  async getCampaign(actor: ActorContext, id: string): Promise<CampaignRow> {
    const campaign = await this.prisma.whatsAppCampaign.findUnique({ where: { id }, include: { template: true } });
    if (!campaign) throw new NotFoundException('Campaign not found.');
    this.assertAccess(actor, campaign);
    return campaign;
  }

  private async assertEnabled() {
    const settings = await this.settings.getSettings();
    if (!settings.enabled) throw new UnprocessableEntityException('WhatsApp campaigns are currently disabled by a Super Admin.');
    return settings;
  }

  // ---------------------------------------------------------------------------------------------- stats

  async statsFor(campaignId: string): Promise<RecipientStats> {
    const rows = await this.prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT ${RECIPIENT_STATS_SQL}
      FROM whatsapp_campaign_recipients r
      WHERE r.campaign_id = ${campaignId}
    `;
    return shapeStats(rows[0]);
  }

  async statsForMany(campaignIds: string[]): Promise<Map<string, RecipientStats>> {
    const map = new Map<string, RecipientStats>();
    if (!campaignIds.length) return map;
    const rows = await this.prisma.$queryRaw<Array<Record<string, unknown> & { campaignId: string }>>`
      SELECT r.campaign_id AS "campaignId", ${RECIPIENT_STATS_SQL}
      FROM whatsapp_campaign_recipients r
      WHERE r.campaign_id IN (${Prisma.join(campaignIds)})
      GROUP BY r.campaign_id
    `;
    for (const row of rows) map.set(row.campaignId, shapeStats(row));
    return map;
  }

  async validationSummary(campaignId: string, emptyRows: number) {
    const grouped = await this.prisma.whatsAppCampaignRecipient.groupBy({
      by: ['validationStatus'],
      where: { campaignId },
      _count: { _all: true },
    });
    const counts: Record<string, number> = {};
    for (const g of grouped) counts[g.validationStatus] = g._count._all;
    const uniqueValidNumbers = await this.prisma.whatsAppCampaignRecipient.count({
      where: { campaignId, phoneE164: { not: null }, validationStatus: { not: 'DUPLICATE' } },
    });
    const reasons = await this.prisma.whatsAppCampaignRecipient.groupBy({
      by: ['validationStatus', 'validationReason'],
      where: { campaignId, validationStatus: { in: ['INVALID', 'DUPLICATE', 'SUPPRESSED'] } },
      _count: { _all: true },
    });
    const consentBasis = await this.prisma.whatsAppCampaignRecipient.groupBy({
      by: ['consentBasis'],
      where: { campaignId, validationStatus: 'VALID' },
      _count: { _all: true },
    });
    return {
      ...summariseValidation(counts, emptyRows, uniqueValidNumbers),
      reasons: reasons.map((r) => ({ status: r.validationStatus, reason: r.validationReason, count: r._count._all })),
      consentBasis: consentBasis.map((c) => ({ basis: c.consentBasis, count: c._count._all })),
      needsAttestation: consentBasis.some((c) => c.consentBasis === 'ADMIN_ATTESTATION' && c._count._all > 0),
    };
  }

  // ---------------------------------------------------------------------------------------------- presentation

  presentCampaign(campaign: CampaignRow, stats?: RecipientStats) {
    const s = stats ?? EMPTY_STATS;
    return {
      id: campaign.id,
      code: campaign.code,
      name: campaign.name,
      status: campaign.status,
      template: campaign.templateName
        ? { id: campaign.templateId, name: campaign.templateName, language: campaign.templateLanguage }
        : campaign.template
          ? { id: campaign.template.id, name: campaign.template.name, language: campaign.template.language }
          : null,
      createdBy: { id: campaign.createdById, label: campaign.createdByLabel },
      createdAt: campaign.createdAt,
      confirmedAt: campaign.confirmedAt,
      startedAt: campaign.startedAt,
      completedAt: campaign.completedAt,
      cancelledAt: campaign.cancelledAt,
      sourceFileName: campaign.sourceFileName,
      columns: campaign.columns,
      columnMapping: campaign.columnMapping,
      defaultCountry: campaign.defaultCountry,
      pausedReason: campaign.pausedReason,
      lastError: campaign.lastError,
      consentAttested: campaign.consentAttested,
      totalRows: campaign.totalRows,
      progressPercent: campaignProgressPercent(s),
      stats: s,
    };
  }

  // ---------------------------------------------------------------------------------------------- create / upload

  async createFromUpload(
    actor: ActorContext,
    file: { originalname: string; buffer: Buffer } | undefined,
    options: { idempotencyKey?: string | null; defaultCountry?: string },
  ) {
    const settings = await this.assertEnabled();
    if (!file?.buffer) throw new BadRequestException('Choose a file to upload.');

    const key = options.idempotencyKey?.trim() || null;
    if (key) {
      const existing = await this.prisma.whatsAppCampaign.findUnique({
        where: { createdById_createIdempotencyKey: { createdById: actor.id, createIdempotencyKey: key } },
        include: { template: true },
      });
      if (existing) return this.detail(actor, existing.id, { idempotentReplay: true });
    }

    const country =
      options.defaultCountry && isValidCountryCode(options.defaultCountry)
        ? options.defaultCountry.toUpperCase()
        : settings.defaultCountry;

    let parsed;
    try {
      parsed = await parseCampaignFile(file.originalname, file.buffer, fileLimitsFromEnv());
    } catch (err) {
      if (err instanceof CampaignFileError) {
        throw new BadRequestException({ code: err.code, message: err.message });
      }
      this.logger.error(`Campaign file parse failed: ${err instanceof Error ? err.message : String(err)}`);
      throw new BadRequestException({ code: 'CORRUPT_FILE', message: 'The file could not be read. It may be corrupted.' });
    }

    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { email: true, phone: true, adminProfile: { select: { fullName: true } } },
    });
    const label = user?.adminProfile?.fullName || user?.email || user?.phone || actor.id;
    const suggestion = suggestColumnMapping(parsed.headers);

    let campaign: CampaignRow;
    try {
      campaign = await this.prisma.whatsAppCampaign.create({
        data: {
          code: generateCode(),
          status: 'DRAFT',
          createdById: actor.id,
          createdByLabel: String(label).slice(0, 200),
          createIdempotencyKey: key,
          sourceFileName: file.originalname.replace(/[^\w.\- ()]/g, '_').slice(0, 200),
          sourceFileSize: file.buffer.length,
          sourceFileSha256: parsed.sha256,
          columns: parsed.headers as unknown as Prisma.InputJsonValue,
          columnMapping: suggestion.phoneColumn
            ? ({ phoneColumn: suggestion.phoneColumn, nameColumn: suggestion.nameColumn, emailColumn: suggestion.emailColumn } as Prisma.InputJsonValue)
            : Prisma.DbNull,
          defaultCountry: country,
          totalRows: parsed.rows.length,
          emptyRows: parsed.emptyRows,
          unknownNumberPolicy: settings.unknownNumberPolicy,
          ratePerSecond: settings.ratePerSecond,
          concurrency: settings.concurrency,
          maxAttempts: settings.maxAttempts,
        },
        include: { template: true },
      });
    } catch (err) {
      if (key && isUniqueViolation(err)) {
        const existing = await this.prisma.whatsAppCampaign.findUnique({
          where: { createdById_createIdempotencyKey: { createdById: actor.id, createIdempotencyKey: key } },
        });
        if (existing) return this.detail(actor, existing.id, { idempotentReplay: true });
      }
      throw err;
    }

    try {
      for (let i = 0; i < parsed.rows.length; i += INSERT_CHUNK) {
        const chunk = parsed.rows.slice(i, i + INSERT_CHUNK);
        await this.prisma.whatsAppCampaignRecipient.createMany({
          data: chunk.map((row) => ({
            campaignId: campaign.id,
            rowNumber: row.rowNumber,
            rawData: Object.fromEntries(parsed.headers.map((h, idx) => [h, row.values[idx] ?? ''])) as Prisma.InputJsonValue,
          })),
        });
      }
    } catch (err) {
      // A half-stored upload is worse than none: remove it so the admin can retry cleanly.
      await this.prisma.whatsAppCampaign.delete({ where: { id: campaign.id } }).catch(() => undefined);
      throw err;
    }

    await writeCampaignAudit(this.prisma, actor, {
      action: 'WHATSAPP_CAMPAIGN_UPLOADED',
      resourceType: 'WHATSAPP_CAMPAIGN',
      resourceId: campaign.id,
      newValue: { code: campaign.code, rows: parsed.rows.length, fileKind: parsed.kind, sha256: parsed.sha256 },
    });

    if (suggestion.phoneColumn) await this.revalidate(campaign.id);
    return this.detail(actor, campaign.id, { suggestion });
  }

  // ---------------------------------------------------------------------------------------------- configure + validate

  async configure(actor: ActorContext, id: string, input: CampaignConfigureInput) {
    const campaign = await this.getCampaign(actor, id);
    if (campaign.status !== 'DRAFT') throw new ConflictException('This campaign has already been confirmed and can no longer be edited.');
    const columns = (campaign.columns as unknown as string[]) ?? [];
    const current = readMapping(campaign);
    const data: Prisma.WhatsAppCampaignUpdateInput = {};

    const pick = (value: string | null | undefined, field: string, required: boolean) => {
      if (value == null || value === '') {
        if (required) throw new BadRequestException(`Choose the ${field} column.`);
        return null;
      }
      if (!columns.includes(value)) throw new BadRequestException(`Column "${value}" is not in the uploaded file.`);
      return value;
    };

    const phoneColumn = input.phoneColumn !== undefined ? pick(input.phoneColumn, 'phone number', true) : current.phoneColumn;
    const nameColumn = input.nameColumn !== undefined ? pick(input.nameColumn, 'name', false) : current.nameColumn;
    const emailColumn = input.emailColumn !== undefined ? pick(input.emailColumn, 'email', false) : current.emailColumn;
    let variables = current.variables;
    if (input.variables !== undefined) {
      variables = {};
      for (const [index, spec] of Object.entries(input.variables ?? {})) {
        if (!/^\d+$/.test(index)) throw new BadRequestException('Invalid template variable index.');
        const source = String(spec.source || '').toUpperCase();
        if (!['COLUMN', 'STATIC', 'CANDIDATE_NAME'].includes(source)) throw new BadRequestException('Invalid template variable source.');
        if (source === 'COLUMN') pick(spec.column, `column for variable {{${index}}}`, true);
        variables[index] = { source, column: spec.column, staticValue: spec.staticValue, fallback: spec.fallback };
      }
    }
    if (!phoneColumn) throw new BadRequestException('Choose the phone number column.');
    if (new Set([phoneColumn, nameColumn, emailColumn].filter(Boolean)).size !== [phoneColumn, nameColumn, emailColumn].filter(Boolean).length) {
      throw new BadRequestException('Each column can only be used for one field.');
    }
    data.columnMapping = { phoneColumn, nameColumn, emailColumn, variables } as Prisma.InputJsonValue;

    if (input.defaultCountry !== undefined) {
      if (!isValidCountryCode(input.defaultCountry)) throw new BadRequestException('Invalid default country.');
      data.defaultCountry = input.defaultCountry.toUpperCase();
    }
    if (input.templateId !== undefined) {
      if (input.templateId === null) {
        data.template = { disconnect: true };
        data.templateName = null;
        data.templateLanguage = null;
      } else {
        // Selecting is allowed for any configured template (so its status is visible); execution is gated at confirmation.
        const template = await this.templates.getOrThrow(input.templateId);
        data.template = { connect: { id: template.id } };
        data.templateName = template.name;
        data.templateLanguage = template.language;
      }
    }
    await this.prisma.whatsAppCampaign.update({ where: { id }, data });
    await this.revalidate(id);
    return this.detail(actor, id);
  }

  /**
   * Re-classifies every uploaded row against the current mapping, template, suppression list and consent data.
   * Safe to repeat. Rows are never deleted; each ends as VALID, INVALID, DUPLICATE or SUPPRESSED with a reason.
   */
  async revalidate(campaignId: string) {
    if (this.validating.has(campaignId)) {
      throw new ConflictException('Validation is already running for this campaign. Please wait a moment.');
    }
    this.validating.add(campaignId);
    try {
      const campaign = await this.prisma.whatsAppCampaign.findUniqueOrThrow({ where: { id: campaignId }, include: { template: true } });
      if (campaign.status !== 'DRAFT') throw new ConflictException('Only draft campaigns can be validated.');
      const mapping = readMapping(campaign);
      if (!mapping.phoneColumn) return;
      const settings = await this.settings.getSettings();

      const template = campaign.template;
      let variableSpecs: TemplateVariableSpec[] | null = null;
      if (template) {
        variableSpecs = effectiveVariableSpecs(
          { bodyVariableCount: template.bodyVariableCount, variableMapping: template.variableMapping },
          mapping.variables,
        );
        // A variable without a mapping cannot be filled for anyone: surface it as a template-level problem instead.
        if (variableSpecs.length < template.bodyVariableCount) variableSpecs = null;
      }

      await this.prisma.whatsAppCampaignRecipient.updateMany({
        where: { campaignId },
        data: {
          validationStatus: 'PENDING',
          validationReason: null,
          validationDetail: null,
          consentBasis: null,
          candidateId: null,
          phoneE164: null,
          templateParams: Prisma.DbNull,
        },
      });

      const ctx: Omit<ClassifyContext, 'lookups'> = {
        defaultCountry: campaign.defaultCountry,
        mapping: { phoneColumn: mapping.phoneColumn, nameColumn: mapping.nameColumn, emailColumn: mapping.emailColumn },
        policy: settings.unknownNumberPolicy,
        variableSpecs,
        seen: new Set<string>(),
      };

      let cursor = 0;
      for (;;) {
        const batch = await this.prisma.whatsAppCampaignRecipient.findMany({
          where: { campaignId, rowNumber: { gt: cursor } },
          orderBy: { rowNumber: 'asc' },
          take: VALIDATE_BATCH,
          select: { id: true, rowNumber: true, rawData: true },
        });
        if (!batch.length) break;
        cursor = batch[batch.length - 1]!.rowNumber;
        const rows: SourceRow[] = batch.map((r) => ({ id: r.id, rowNumber: r.rowNumber, values: r.rawData as Record<string, string> }));
        const phones = collectPhones(rows, ctx.mapping as ColumnMappingInput, campaign.defaultCountry);
        const lookups = await this.consent.buildLookups(phones, campaign.defaultCountry);
        const results = classifyRows(rows, { ...ctx, lookups });
        await this.writeClassifications(results);
      }
    } finally {
      this.validating.delete(campaignId);
    }
  }

  private async writeClassifications(results: RowClassification[]) {
    if (!results.length) return;
    const col = <T,>(pick: (r: RowClassification) => T) => results.map(pick);
    await this.prisma.$executeRaw`
      UPDATE whatsapp_campaign_recipients AS r SET
        candidate_name = v.candidate_name,
        email = v.email,
        raw_phone = v.raw_phone,
        phone_e164 = v.phone_e164,
        validation_status = v.validation_status,
        validation_reason = v.validation_reason,
        validation_detail = v.validation_detail,
        consent_basis = v.consent_basis,
        candidate_id = v.candidate_id,
        template_params = v.template_params::jsonb,
        updated_at = (NOW() AT TIME ZONE 'UTC')
      FROM (
        SELECT * FROM unnest(
          ${col((r) => r.id)}::text[],
          ${col((r) => r.candidateName)}::text[],
          ${col((r) => r.email)}::text[],
          ${col((r) => r.rawPhone)}::text[],
          ${col((r) => r.phoneE164)}::text[],
          ${col((r) => r.validationStatus)}::text[],
          ${col((r) => r.validationReason)}::text[],
          ${col((r) => r.validationDetail)}::text[],
          ${col((r) => r.consentBasis)}::text[],
          ${col((r) => r.candidateId)}::text[],
          ${col((r) => (r.templateParams ? JSON.stringify(r.templateParams) : null))}::text[]
        ) AS t(id, candidate_name, email, raw_phone, phone_e164, validation_status, validation_reason,
               validation_detail, consent_basis, candidate_id, template_params)
      ) AS v
      WHERE r.id = v.id
    `;
  }

  // ---------------------------------------------------------------------------------------------- detail / preview

  async detail(actor: ActorContext, id: string, extra: Record<string, unknown> = {}) {
    const campaign = await this.getCampaign(actor, id);
    const [stats, validation] = await Promise.all([
      this.statsFor(id),
      this.validationSummary(id, campaign.emptyRows),
    ]);
    const settings = await this.settings.getSettings();
    return {
      campaign: this.presentCampaign(campaign, stats),
      validation,
      template: campaign.template ? this.templates.present(campaign.template) : null,
      policy: { unknownNumberPolicy: campaign.unknownNumberPolicy ?? settings.unknownNumberPolicy },
      ...extra,
    };
  }

  async preview(actor: ActorContext, id: string) {
    const campaign = await this.getCampaign(actor, id);
    if (!campaign.template) throw new BadRequestException('Select a template first.');
    const sample = await this.prisma.whatsAppCampaignRecipient.findFirst({
      where: { campaignId: id, validationStatus: 'VALID' },
      orderBy: { rowNumber: 'asc' },
      select: { candidateName: true, templateParams: true, rowNumber: true },
    });
    const params = Array.isArray(sample?.templateParams) ? (sample!.templateParams as string[]) : [];
    const record: TemplateRecord = { ...campaign.template, variableMapping: campaign.template.variableMapping, components: campaign.template.components };
    return {
      template: this.templates.present(campaign.template),
      preview: renderTemplatePreview(record, params),
      sample: sample ? { rowNumber: sample.rowNumber, candidateName: sample.candidateName, params } : null,
    };
  }

  // ---------------------------------------------------------------------------------------------- confirm

  /**
   * Explicit administrator confirmation: freezes the recipients and queues them. Safe to repeat:
   * the same Idempotency-Key returns the original result and a second key can never queue the campaign again.
   */
  async confirm(
    actor: ActorContext,
    id: string,
    input: { name: string; idempotencyKey: string; consentAttested?: boolean },
  ) {
    const settings = await this.assertEnabled();
    const key = input.idempotencyKey?.trim();
    if (!key || key.length < 8 || key.length > 128) {
      throw new BadRequestException('A confirmation key (Idempotency-Key) is required.');
    }
    const name = (input.name || '').trim();
    if (name.length < 3 || name.length > 120) throw new BadRequestException('Enter a campaign name between 3 and 120 characters.');

    let campaign = await this.getCampaign(actor, id);
    if (campaign.status !== 'DRAFT') {
      if (campaign.confirmIdempotencyKey === key) return { ...(await this.detail(actor, id)), idempotentReplay: true };
      throw new ConflictException('This campaign has already been confirmed.');
    }
    if (!campaign.template) throw new UnprocessableEntityException('Select a template before sending.');
    const mapping = readMapping(campaign);
    if (!mapping.phoneColumn) throw new UnprocessableEntityException('Map the phone number column before sending.');

    // Template gate: pending-review / rejected / paused / inactive templates never run.
    const template = await this.templates.assertExecutable(campaign.template.id, actor);
    const specs = effectiveVariableSpecs(
      { bodyVariableCount: template.bodyVariableCount, variableMapping: template.variableMapping },
      mapping.variables,
    );
    if (specs.length < template.bodyVariableCount) {
      const missing = Array.from({ length: template.bodyVariableCount }, (_, i) => i + 1).filter((i) => !specs.some((s) => s.index === i));
      throw new UnprocessableEntityException(`Map the template variable(s) ${missing.map((i) => `{{${i}}}`).join(', ')} to a column or a fixed value before sending.`);
    }

    // Fresh classification: picks up opt-outs and consent changes since the file was uploaded.
    await this.revalidate(id);
    const eligible = await this.prisma.whatsAppCampaignRecipient.count({ where: { campaignId: id, validationStatus: 'VALID' } });
    if (!eligible) throw new UnprocessableEntityException('There are no eligible recipients to send to.');
    const attestedRows = await this.prisma.whatsAppCampaignRecipient.count({
      where: { campaignId: id, validationStatus: 'VALID', consentBasis: 'ADMIN_ATTESTATION' },
    });
    if (attestedRows > 0 && input.consentAttested !== true) {
      throw new UnprocessableEntityException({
        code: 'CONSENT_ATTESTATION_REQUIRED',
        message: `${attestedRows} recipient(s) have no consent record on the platform. Confirm that you hold their opt-in to receive WhatsApp marketing messages, or remove them from the file.`,
      });
    }

    campaign = await this.getCampaign(actor, id);
    const now = new Date();
    const queued = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.whatsAppCampaign.updateMany({
        where: { id, status: 'DRAFT' },
        data: {
          status: 'QUEUED',
          name,
          confirmIdempotencyKey: key,
          confirmedAt: now,
          templateId: template.id,
          templateName: template.name,
          templateLanguage: template.language,
          consentAttested: attestedRows > 0,
          consentAttestedAt: attestedRows > 0 ? now : null,
          unknownNumberPolicy: settings.unknownNumberPolicy,
          ratePerSecond: settings.ratePerSecond,
          concurrency: settings.concurrency,
          maxAttempts: settings.maxAttempts,
        },
      });
      if (claimed.count === 0) return false;
      await tx.$executeRaw`
        UPDATE whatsapp_campaign_recipients
        SET submission_status = 'QUEUED', queued_at = ${now}, updated_at = (NOW() AT TIME ZONE 'UTC')
        WHERE campaign_id = ${id} AND validation_status = 'VALID' AND submission_status = 'NOT_QUEUED'
      `;
      return true;
    });
    if (!queued) {
      const latest = await this.getCampaign(actor, id);
      if (latest.confirmIdempotencyKey === key) return { ...(await this.detail(actor, id)), idempotentReplay: true };
      throw new ConflictException('This campaign has already been confirmed.');
    }

    await writeCampaignAudit(this.prisma, actor, {
      action: 'WHATSAPP_CAMPAIGN_CONFIRMED',
      resourceType: 'WHATSAPP_CAMPAIGN',
      resourceId: id,
      newValue: {
        code: campaign.code,
        name,
        template: `${template.name}/${template.language}`,
        eligibleRecipients: eligible,
        consentAttested: attestedRows > 0,
      },
    });
    await this.enqueueDispatch(id);
    return this.detail(actor, id);
  }

  async enqueueDispatch(campaignId: string, scheduleAt?: Date) {
    const result = await this.cloudTasks.enqueueWhatsAppJob(
      { type: CAMPAIGN_TASK_TYPES.dispatch, campaignId },
      () => this.worker.dispatch(campaignId),
      scheduleAt,
    );
    if (result?.mode !== 'cloud-tasks' && process.env.NODE_ENV === 'production') {
      // On Cloud Run (CPU only during requests) an in-process fallback can stall once the response is sent;
      // the recovery sweep / Cloud Scheduler `campaign_recover` job is what picks the campaign up.
      this.logger.warn(JSON.stringify({ msg: 'campaign_dispatch_not_queued_in_cloud_tasks', campaignId, mode: result?.mode ?? 'unknown' }));
    }
    return result;
  }

  // ---------------------------------------------------------------------------------------------- lifecycle actions

  async pause(actor: ActorContext, id: string) {
    const campaign = await this.getCampaign(actor, id);
    const result = await this.prisma.whatsAppCampaign.updateMany({
      where: { id, status: { in: ['QUEUED', 'PROCESSING'] } },
      data: { status: 'PAUSED', pausedReason: 'Paused by an administrator' },
    });
    if (!result.count) throw new ConflictException(`A ${campaign.status.toLowerCase()} campaign cannot be paused.`);
    await writeCampaignAudit(this.prisma, actor, { action: 'WHATSAPP_CAMPAIGN_PAUSED', resourceType: 'WHATSAPP_CAMPAIGN', resourceId: id });
    return this.detail(actor, id);
  }

  async resume(actor: ActorContext, id: string) {
    const campaign = await this.getCampaign(actor, id);
    if (campaign.status !== 'PAUSED') throw new ConflictException('Only a paused campaign can be resumed.');
    if (!campaign.template) throw new UnprocessableEntityException('The campaign has no template.');
    await this.templates.assertExecutable(campaign.template.id, actor);
    const result = await this.prisma.whatsAppCampaign.updateMany({
      where: { id, status: 'PAUSED' },
      data: { status: 'QUEUED', pausedReason: null, lastError: null },
    });
    if (result.count) {
      await writeCampaignAudit(this.prisma, actor, { action: 'WHATSAPP_CAMPAIGN_RESUMED', resourceType: 'WHATSAPP_CAMPAIGN', resourceId: id });
      await this.enqueueDispatch(id);
    }
    return this.detail(actor, id);
  }

  async cancel(actor: ActorContext, id: string) {
    const campaign = await this.getCampaign(actor, id);
    if (['COMPLETED', 'CANCELLED'].includes(campaign.status)) throw new ConflictException(`This campaign is already ${campaign.status.toLowerCase()}.`);
    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.whatsAppCampaign.update({
        where: { id },
        data: { status: 'CANCELLED', cancelledAt: now, pausedReason: null, workerLeaseUntil: null },
      });
      // Waiting rows and claimed-but-not-yet-sent rows are withdrawn. Rows whose Graph call may
      // already have left the process are parked as UNCERTAIN (they cannot be recalled safely).
      const skipped = await tx.whatsAppCampaignRecipient.updateMany({
        where: { campaignId: id, submissionStatus: { in: ['QUEUED', 'PROCESSING'] }, apiCallStartedAt: null },
        data: {
          submissionStatus: 'SKIPPED',
          failureCode: 'CANCELLED',
          failureReason: 'Campaign cancelled before this message was sent.',
          nextAttemptAt: null,
          leaseExpiresAt: null,
        },
      });
      const uncertain = await tx.whatsAppCampaignRecipient.updateMany({
        where: { campaignId: id, submissionStatus: 'PROCESSING', apiCallStartedAt: { not: null } },
        data: {
          submissionStatus: 'UNCERTAIN',
          failureCode: 'OUTCOME_UNKNOWN',
          failureReason: 'Campaign cancelled while this message was being submitted. It may or may not have been sent.',
          leaseExpiresAt: null,
          nextAttemptAt: null,
        },
      });
      return { skipped: skipped.count, uncertain: uncertain.count };
    });
    await writeCampaignAudit(this.prisma, actor, {
      action: 'WHATSAPP_CAMPAIGN_CANCELLED',
      resourceType: 'WHATSAPP_CAMPAIGN',
      resourceId: id,
      newValue: result,
    });
    return this.detail(actor, id);
  }

  /** Draft only: removes the uploaded candidate data entirely. */
  async discardDraft(actor: ActorContext, id: string) {
    const campaign = await this.getCampaign(actor, id);
    if (campaign.status !== 'DRAFT') throw new ConflictException('Only draft campaigns can be discarded. Cancel a running campaign instead.');
    await this.prisma.whatsAppCampaign.delete({ where: { id } });
    await writeCampaignAudit(this.prisma, actor, { action: 'WHATSAPP_CAMPAIGN_DISCARDED', resourceType: 'WHATSAPP_CAMPAIGN', resourceId: id, oldValue: { code: campaign.code } });
    return { discarded: true };
  }

  /**
   * Explicitly re-queues recipients whose submission outcome is unknown. They may already have been sent, so this
   * is a deliberate administrator decision and is audited; it is never automatic.
   */
  async requeueUncertain(actor: ActorContext, id: string) {
    const campaign = await this.getCampaign(actor, id);
    if (['DRAFT', 'CANCELLED'].includes(campaign.status)) throw new ConflictException('This campaign cannot resend messages.');
    if (campaign.template) await this.templates.assertExecutable(campaign.template.id, actor);
    const result = await this.prisma.whatsAppCampaignRecipient.updateMany({
      where: { campaignId: id, submissionStatus: 'UNCERTAIN', metaMessageId: null },
      data: { submissionStatus: 'QUEUED', nextAttemptAt: null, failureCode: null, failureReason: null, apiCallStartedAt: null },
    });
    if (result.count) {
      await this.prisma.whatsAppCampaign.updateMany({ where: { id, status: 'COMPLETED' }, data: { status: 'QUEUED', completedAt: null } });
      await this.enqueueDispatch(id);
    }
    await writeCampaignAudit(this.prisma, actor, {
      action: 'WHATSAPP_CAMPAIGN_UNCERTAIN_REQUEUED',
      resourceType: 'WHATSAPP_CAMPAIGN',
      resourceId: id,
      newValue: { requeued: result.count },
    });
    return { requeued: result.count };
  }

  // ---------------------------------------------------------------------------------------------- lists

  private rangeFrom(query: Pick<CampaignListQuery, 'preset' | 'from' | 'to'>): DateRange | null {
    try {
      return resolveDateRange(query.preset, { from: query.from, to: query.to });
    } catch (err) {
      if (err instanceof DateRangeError) throw new BadRequestException(err.message);
      throw err;
    }
  }

  /** Visibility + filters shared by history, overview and exports. */
  campaignWhere(actor: ActorContext, query: Partial<CampaignListQuery>, options: { includeDrafts?: boolean } = {}): Prisma.WhatsAppCampaignWhereInput {
    const range = this.rangeFrom(query);
    const where: Prisma.WhatsAppCampaignWhereInput = {};
    if (!isSuperAdmin(actor) || query.mine) where.createdById = actor.id;
    if (range) where.createdAt = { gte: range.from, lt: range.to };
    if (query.status) where.status = query.status;
    else if (!options.includeDrafts) where.status = { not: 'DRAFT' };
    const search = (query.search || '').trim().slice(0, 100);
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { code: { contains: search, mode: 'insensitive' } },
        { templateName: { contains: search, mode: 'insensitive' } },
      ];
    }
    return where;
  }

  async list(actor: ActorContext, query: CampaignListQuery) {
    const where = this.campaignWhere(actor, query, { includeDrafts: query.status === 'DRAFT' });
    const [total, rows] = await Promise.all([
      this.prisma.whatsAppCampaign.count({ where }),
      this.prisma.whatsAppCampaign.findMany({
        where,
        include: { template: true },
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);
    const stats = await this.statsForMany(rows.map((r) => r.id));
    return {
      items: rows.map((row) => this.presentCampaign(row, stats.get(row.id) ?? EMPTY_STATS)),
      pagination: { page: query.page, pageSize: query.pageSize, total },
    };
  }

  /** Overview cards + day-by-day activity for campaigns created in the selected range (India time). */
  async overview(actor: ActorContext, query: Pick<CampaignListQuery, 'preset' | 'from' | 'to' | 'mine'>) {
    const range = this.rangeFrom(query) ?? this.rangeFrom({ preset: 'last30' })!;
    const scope = !isSuperAdmin(actor) || query.mine ? Prisma.sql`AND c.created_by = ${actor.id}` : Prisma.empty;

    const totals = await this.prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT
        COUNT(DISTINCT c.id)::int AS "campaigns",
        ${RECIPIENT_STATS_SQL}
      FROM whatsapp_campaigns c
      LEFT JOIN whatsapp_campaign_recipients r ON r.campaign_id = c.id
      WHERE c.status <> 'DRAFT' AND c.created_at >= ${range.from} AND c.created_at < ${range.to} ${scope}
    `;
    const daily = await this.prisma.$queryRaw<Array<Record<string, unknown> & { day: string }>>`
      SELECT
        to_char(c.created_at + interval '5 hours 30 minutes', 'YYYY-MM-DD') AS "day",
        COUNT(DISTINCT c.id)::int AS "campaigns",
        ${RECIPIENT_STATS_SQL}
      FROM whatsapp_campaigns c
      LEFT JOIN whatsapp_campaign_recipients r ON r.campaign_id = c.id
      WHERE c.status <> 'DRAFT' AND c.created_at >= ${range.from} AND c.created_at < ${range.to} ${scope}
      GROUP BY 1
    `;
    const byDay = new Map(daily.map((d) => [d.day, d]));
    const first = totals[0] ?? {};
    return {
      range: { from: range.from, to: range.to, label: range.label },
      totals: { campaigns: Number(first.campaigns ?? 0), ...shapeStats(first) },
      chart: daysInRange(range).map((day) => {
        const row = byDay.get(day);
        const s = shapeStats(row);
        return { day, campaigns: Number(row?.campaigns ?? 0), recipients: s.recipients, submitted: s.submitted, sent: s.sent, delivered: s.delivered, read: s.read, failed: s.failed };
      }),
      timezone: 'Asia/Kolkata',
      basis: 'Campaigns are counted on the day they were created; delivery figures are the latest persisted status.',
      generatedAt: istDayKey(new Date()),
    };
  }

  // ---------------------------------------------------------------------------------------------- recipients (report table)

  async recipients(
    actor: ActorContext,
    id: string,
    query: { filter?: RecipientFilter; search?: string; page: number; pageSize: number },
  ) {
    const campaign = await this.getCampaign(actor, id);
    const search = recipientSearchWhere(query.search);
    const where: Prisma.WhatsAppCampaignRecipientWhereInput = {
      AND: [{ campaignId: id }, recipientFilterWhere(query.filter), ...(search ? [search] : [])],
    };
    const [total, rows] = await Promise.all([
      this.prisma.whatsAppCampaignRecipient.count({ where }),
      this.prisma.whatsAppCampaignRecipient.findMany({
        where,
        orderBy: { rowNumber: 'asc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);
    return {
      items: rows.map((r) => ({
        id: r.id,
        rowNumber: r.rowNumber,
        candidateName: r.candidateName,
        phone: r.phoneE164 ?? r.rawPhone,
        campaignCode: campaign.code,
        campaignName: campaign.name,
        templateName: campaign.templateName,
        validationStatus: r.validationStatus,
        validationReason: r.validationReason,
        validationDetail: r.validationDetail,
        submissionStatus: r.submissionStatus,
        deliveryStatus: r.deliveryStatus,
        metaMessageId: r.metaMessageId,
        failureCode: r.failureCode,
        failureReason: r.failureReason,
        attemptCount: r.attemptCount,
        createdAt: r.createdAt,
        submittedAt: r.submittedAt,
        sentAt: r.sentAt,
        deliveredAt: r.deliveredAt,
        readAt: r.readAt,
      })),
      pagination: { page: query.page, pageSize: query.pageSize, total },
    };
  }

  async events(actor: ActorContext, id: string, recipientId: string) {
    await this.getCampaign(actor, id);
    const rows = await this.prisma.whatsAppMessageEvent.findMany({
      where: { campaignId: id, recipientId },
      orderBy: [{ receivedAt: 'asc' }],
      take: 200,
      select: { id: true, source: true, eventType: true, eventTimestamp: true, receivedAt: true, errorCode: true, errorMessage: true },
    });
    return { items: rows };
  }

  // ---------------------------------------------------------------------------------------------- operations (Super Admin)

  /** Cross-campaign operational view: queue depth, stuck work and recent failures. */
  async operations() {
    const [active, queueRows, stale, recentFailures, byStatus] = await Promise.all([
      this.prisma.whatsAppCampaign.findMany({
        where: { status: { in: ['QUEUED', 'PROCESSING', 'PAUSED'] } },
        include: { template: true },
        orderBy: { updatedAt: 'desc' },
        take: 50,
      }),
      this.prisma.$queryRaw<Array<{ submissionStatus: string; count: number }>>`
        SELECT submission_status AS "submissionStatus", COUNT(*)::int AS "count"
        FROM whatsapp_campaign_recipients r
        JOIN whatsapp_campaigns c ON c.id = r.campaign_id
        WHERE c.status IN ('QUEUED', 'PROCESSING', 'PAUSED') AND r.validation_status = 'VALID'
        GROUP BY 1
      `,
      this.prisma.whatsAppCampaign.count({
        where: { status: { in: ['QUEUED', 'PROCESSING'] }, updatedAt: { lt: new Date(Date.now() - 10 * 60_000) } },
      }),
      this.prisma.whatsAppCampaignRecipient.groupBy({
        by: ['failureCode'],
        where: { submissionStatus: 'FAILED', failedAt: { gte: new Date(Date.now() - 24 * 3600_000) } },
        _count: { _all: true },
        orderBy: { _count: { failureCode: 'desc' } },
        take: 10,
      }),
      this.prisma.whatsAppCampaign.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    const stats = await this.statsForMany(active.map((c) => c.id));
    return {
      activeCampaigns: active.map((c) => this.presentCampaign(c, stats.get(c.id) ?? EMPTY_STATS)),
      queueDepth: queueRows,
      possiblyStalledCampaigns: stale,
      failuresLast24h: recentFailures.map((f) => ({ code: f.failureCode, count: f._count._all })),
      campaignsByStatus: byStatus.map((s) => ({ status: s.status, count: s._count._all })),
    };
  }
}
