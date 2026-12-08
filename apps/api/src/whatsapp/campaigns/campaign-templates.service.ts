import { BadRequestException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '../../prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { WhatsAppService } from '../whatsapp.service';
import { TEMPLATE_STATUSES, type TemplateStatus } from './campaign.constants';
import { type ActorContext, writeCampaignAudit } from './campaign-config.service';
import {
  bodyVariableCount,
  isHttpsUrl,
  parseMetaTemplate,
  parseVariableMapping,
  templateExecutionBlockers,
  type MetaTemplateSummary,
  type TemplateRecord,
} from './campaign-template.util';

export type TemplateUpdateInput = {
  displayName?: string | null;
  category?: string;
  headerText?: string | null;
  bodyText?: string | null;
  footerText?: string | null;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  variableMapping?: unknown;
  /** Manual status change. Only conservative changes are allowed unless Meta lookups are not configured. */
  status?: TemplateStatus;
  confirmApprovedByMeta?: boolean;
};

type DbTemplate = Prisma.WhatsAppCampaignTemplateGetPayload<object>;

/** Meta language codes: "en" must also match "en_US" etc. when Meta only knows the regional code. */
function sameLanguage(configured: string, meta: string) {
  const a = configured.toLowerCase().replace('-', '_');
  const b = meta.toLowerCase().replace('-', '_');
  return a === b;
}

@Injectable()
export class CampaignTemplatesService {
  private readonly logger = new Logger(CampaignTemplatesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsapp: WhatsAppService,
    private readonly config: ConfigService,
  ) {}

  metaLookupConfigured() {
    return Boolean((this.config.get<string>('WHATSAPP_BUSINESS_ACCOUNT_ID') || '').trim());
  }

  toRecord(row: DbTemplate): TemplateRecord {
    return { ...row, variableMapping: row.variableMapping, components: row.components };
  }

  /** API shape. Never includes credentials; `executable` is computed, not stored. */
  present(row: DbTemplate) {
    const blockers = templateExecutionBlockers(this.toRecord(row));
    return {
      id: row.id,
      name: row.name,
      language: row.language,
      category: row.category,
      status: row.status,
      statusSource: row.statusSource,
      active: row.active,
      displayName: row.displayName,
      headerText: row.headerText,
      bodyText: row.bodyText,
      footerText: row.footerText,
      ctaLabel: row.ctaLabel,
      ctaType: 'STATIC_URL' as const,
      ctaUrl: row.ctaUrl,
      bodyVariableCount: row.bodyVariableCount,
      variableMapping: parseVariableMapping(row.variableMapping),
      metaRejectedReason: row.metaRejectedReason,
      lastSyncedAt: row.lastSyncedAt,
      activatedAt: row.activatedAt,
      executable: blockers.length === 0,
      blockers,
    };
  }

  async list() {
    const rows = await this.prisma.whatsAppCampaignTemplate.findMany({ orderBy: [{ active: 'desc' }, { name: 'asc' }] });
    return {
      metaLookupConfigured: this.metaLookupConfigured(),
      items: rows.map((row) => this.present(row)),
    };
  }

  async getOrThrow(id: string) {
    const row = await this.prisma.whatsAppCampaignTemplate.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Template not found.');
    return row;
  }

  async create(actor: ActorContext, input: { name: string; language: string; category?: string }) {
    const name = input.name.trim();
    if (!/^[a-z0-9_]{1,512}$/.test(name)) {
      throw new BadRequestException('Template names use lowercase letters, numbers and underscores only.');
    }
    const language = input.language.trim();
    if (!/^[a-z]{2,3}(_[A-Za-z]{2,4})?$/.test(language)) throw new BadRequestException('Invalid language code (for example en or en_US).');
    const exists = await this.prisma.whatsAppCampaignTemplate.findUnique({ where: { name_language: { name, language } } });
    if (exists) throw new BadRequestException('This template and language are already configured.');
    const row = await this.prisma.whatsAppCampaignTemplate.create({
      data: { name, language, category: (input.category || 'MARKETING').toUpperCase(), status: 'PENDING_REVIEW', statusSource: 'CONFIG', active: false },
    });
    await writeCampaignAudit(this.prisma, actor, {
      action: 'WHATSAPP_TEMPLATE_CREATED',
      resourceType: 'WHATSAPP_TEMPLATE',
      resourceId: row.id,
      newValue: { name, language },
    });
    return this.present(row);
  }

  async update(actor: ActorContext, id: string, input: TemplateUpdateInput) {
    const before = await this.getOrThrow(id);
    const data: Prisma.WhatsAppCampaignTemplateUpdateInput = {};
    let structuralChange = false;

    if (input.displayName !== undefined) data.displayName = input.displayName?.trim() || null;
    if (input.category !== undefined) {
      const category = input.category.toUpperCase();
      if (!['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(category)) throw new BadRequestException('Invalid template category.');
      if (category !== before.category) structuralChange = true;
      data.category = category;
    }
    for (const key of ['headerText', 'footerText', 'ctaLabel'] as const) {
      const value = input[key];
      if (value === undefined) continue;
      const next = value?.trim() || null;
      if (next !== before[key]) structuralChange = true;
      data[key] = next;
    }
    if (input.ctaUrl !== undefined) {
      const url = input.ctaUrl?.trim() || null;
      if (url && !isHttpsUrl(url)) throw new BadRequestException('The call-to-action URL must be a valid https:// address.');
      if (url !== before.ctaUrl) structuralChange = true;
      data.ctaUrl = url;
    }
    let count = before.bodyVariableCount;
    if (input.bodyText !== undefined) {
      const body = input.bodyText?.trim() || null;
      if (body !== before.bodyText) structuralChange = true;
      data.bodyText = body;
      count = bodyVariableCount(body);
      data.bodyVariableCount = count;
    }
    if (input.variableMapping !== undefined) {
      const specs = parseVariableMapping(input.variableMapping);
      for (const spec of specs) {
        if (spec.index > count) throw new BadRequestException(`Variable {{${spec.index}}} does not exist in the template body.`);
        if (spec.source === 'COLUMN' && !spec.column) throw new BadRequestException(`Variable {{${spec.index}}} needs a column name.`);
        if (spec.source === 'STATIC' && !spec.staticValue?.trim()) throw new BadRequestException(`Variable {{${spec.index}}} needs a static value.`);
      }
      data.variableMapping = specs as unknown as Prisma.InputJsonValue;
      structuralChange = true;
    }

    if (input.status !== undefined && input.status !== before.status) {
      if (!TEMPLATE_STATUSES.includes(input.status)) throw new BadRequestException('Unknown template status.');
      if (input.status === 'APPROVED') {
        if (this.metaLookupConfigured()) {
          throw new UnprocessableEntityException(
            'Approval is read from Meta. Use "Sync from Meta" instead of setting Approved by hand.',
          );
        }
        if (!input.confirmApprovedByMeta) {
          throw new BadRequestException('Confirm that Meta has approved this template before recording it as Approved.');
        }
      }
      data.status = input.status;
      data.statusSource = 'MANUAL';
      if (input.status !== 'APPROVED') data.active = false;
    }
    // Any change to what the template sends must be re-activated deliberately.
    if (structuralChange && before.active) data.active = false;

    const row = await this.prisma.whatsAppCampaignTemplate.update({ where: { id }, data });
    await writeCampaignAudit(this.prisma, actor, {
      action: 'WHATSAPP_TEMPLATE_UPDATED',
      resourceType: 'WHATSAPP_TEMPLATE',
      resourceId: id,
      oldValue: { status: before.status, active: before.active, statusSource: before.statusSource },
      newValue: { status: row.status, active: row.active, statusSource: row.statusSource, fields: Object.keys(data) },
    });
    return this.present(row);
  }

  private applyMeta(row: DbTemplate, meta: MetaTemplateSummary): Prisma.WhatsAppCampaignTemplateUpdateInput {
    const specs = parseVariableMapping(row.variableMapping).filter((s) => s.index <= meta.bodyVariableCount);
    const structureChanged =
      meta.bodyText !== row.bodyText ||
      meta.headerText !== row.headerText ||
      meta.footerText !== row.footerText ||
      meta.bodyVariableCount !== row.bodyVariableCount;
    return {
      status: meta.status,
      statusSource: 'META',
      category: ['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(meta.category) ? meta.category : row.category,
      headerText: meta.headerText,
      bodyText: meta.bodyText,
      footerText: meta.footerText,
      ctaLabel: meta.ctaLabel ?? row.ctaLabel,
      ctaUrl: meta.ctaUrl ?? row.ctaUrl,
      bodyVariableCount: meta.bodyVariableCount,
      variableMapping: specs as unknown as Prisma.InputJsonValue,
      components: meta.components as unknown as Prisma.InputJsonValue,
      metaTemplateId: meta.id,
      metaRejectedReason: meta.rejectedReason,
      lastSyncedAt: new Date(),
      // Only an unchanged, still-approved template stays active; anything else needs a fresh activation.
      ...(meta.status !== 'APPROVED' || structureChanged ? { active: false } : {}),
    };
  }

  /**
   * Reads the template from Meta. The only path that can produce an APPROVED status automatically.
   * Not found on Meta is reported, never papered over.
   */
  async syncFromMeta(actor: ActorContext | null, id: string) {
    const row = await this.getOrThrow(id);
    const fetched = await this.whatsapp.fetchMessageTemplates(row.name);
    if (!fetched.configured) {
      return {
        synced: false as const,
        reason: 'META_LOOKUP_NOT_CONFIGURED',
        message: 'WHATSAPP_BUSINESS_ACCOUNT_ID is not configured, so approval cannot be read from Meta. Record the status manually after confirming it in Meta Business Manager.',
        template: this.present(row),
      };
    }
    if (!fetched.ok) {
      this.logger.warn(`Template sync failed for ${row.name}: ${fetched.message}`);
      return { synced: false as const, reason: 'META_ERROR', message: `Meta could not be reached: ${fetched.message}`, template: this.present(row) };
    }
    const match = fetched.templates.map(parseMetaTemplate).find((t) => t.name === row.name && sameLanguage(row.language, t.language));
    if (!match) {
      return {
        synced: false as const,
        reason: 'NOT_FOUND_ON_META',
        message: `Meta has no template named "${row.name}" in language "${row.language}" on this WhatsApp Business Account.`,
        template: this.present(row),
      };
    }
    const updated = await this.prisma.whatsAppCampaignTemplate.update({ where: { id }, data: this.applyMeta(row, match) });
    if (updated.status !== row.status || updated.active !== row.active) {
      await writeCampaignAudit(this.prisma, actor, {
        action: 'WHATSAPP_TEMPLATE_SYNCED',
        resourceType: 'WHATSAPP_TEMPLATE',
        resourceId: id,
        oldValue: { status: row.status, active: row.active },
        newValue: { status: updated.status, active: updated.active, metaStatus: match.rawStatus },
      });
    }
    return { synced: true as const, metaStatus: match.rawStatus, template: this.present(updated) };
  }

  async activate(actor: ActorContext, id: string, input: { confirmManualApproval?: boolean }) {
    let row = await this.getOrThrow(id);
    if (this.metaLookupConfigured()) {
      const sync = await this.syncFromMeta(actor, id);
      if (!sync.synced) {
        throw new UnprocessableEntityException(`Cannot activate: ${sync.message}`);
      }
      row = await this.getOrThrow(id);
    } else if (row.statusSource !== 'MANUAL' || !input.confirmManualApproval) {
      throw new UnprocessableEntityException(
        'Meta lookups are not configured. Record the approval first and confirm manual activation.',
      );
    }
    const blockers = templateExecutionBlockers({ ...this.toRecord(row), active: true });
    if (blockers.length) throw new UnprocessableEntityException(blockers[0]);
    const updated = await this.prisma.whatsAppCampaignTemplate.update({
      where: { id },
      data: { active: true, activatedBy: actor.id, activatedAt: new Date() },
    });
    await writeCampaignAudit(this.prisma, actor, {
      action: 'WHATSAPP_TEMPLATE_ACTIVATED',
      resourceType: 'WHATSAPP_TEMPLATE',
      resourceId: id,
      newValue: { name: updated.name, language: updated.language, statusSource: updated.statusSource },
    });
    return this.present(updated);
  }

  async deactivate(actor: ActorContext, id: string) {
    const row = await this.getOrThrow(id);
    const updated = await this.prisma.whatsAppCampaignTemplate.update({ where: { id }, data: { active: false } });
    await writeCampaignAudit(this.prisma, actor, {
      action: 'WHATSAPP_TEMPLATE_DEACTIVATED',
      resourceType: 'WHATSAPP_TEMPLATE',
      resourceId: id,
      oldValue: { active: row.active },
    });
    return this.present(updated);
  }

  /**
   * Gate used before a campaign is queued. Pending-review, rejected, paused, inactive or unsynced templates are
   * refused. When Meta lookups are configured the status is re-read live, so a template Meta paused after
   * activation cannot be sent.
   */
  async assertExecutable(id: string, actor: ActorContext | null): Promise<DbTemplate> {
    let row = await this.getOrThrow(id);
    if (this.metaLookupConfigured()) {
      const sync = await this.syncFromMeta(actor, id);
      if (!sync.synced) {
        throw new UnprocessableEntityException(`The template status could not be verified with Meta: ${sync.message}`);
      }
      row = await this.getOrThrow(id);
    }
    const blockers = templateExecutionBlockers(this.toRecord(row));
    if (blockers.length) throw new UnprocessableEntityException(blockers[0]);
    return row;
  }
}
