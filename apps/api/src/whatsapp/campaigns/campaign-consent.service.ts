import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { WhatsAppService } from '../whatsapp.service';
import { OPT_OUT_KEYWORDS } from './campaign.constants';
import { type ActorContext, writeCampaignAudit } from './campaign-config.service';
import { normalizePhone, phoneLookupVariants } from './campaign-phone.util';
import { isOptOutKeyword } from './campaign-reconcile.util';
import type { CandidateConsentRecord, ConsentLookups } from './campaign-validation.util';

const LOOKUP_CHUNK = 500;

/**
 * Central suppression / opt-out handling for campaign messaging.
 * Consent comes from existing platform data (Candidate.whatsappOptIn + the number opted in with) and the
 * suppression list; an Excel file carries no consent information and none is read from it.
 */
@Injectable()
export class CampaignConsentService {
  private readonly logger = new Logger(CampaignConsentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsapp: WhatsAppService,
  ) {}

  ownBusinessNumber(defaultCountry = 'IN'): string | null {
    const display = this.whatsapp.getDisplayPhone();
    if (!display) return null;
    const parsed = normalizePhone(display, defaultCountry);
    return parsed.ok ? parsed.e164 : null;
  }

  /** Live check used at send time so a STOP after confirm still blocks the Graph call. */
  async isSuppressed(phoneE164: string): Promise<boolean> {
    const row = await this.prisma.whatsAppSuppression.findFirst({
      where: { phoneE164, removedAt: null },
      select: { id: true },
    });
    return Boolean(row);
  }

  /**
   * Send-time consent gate. Suppression always blocks. When the row was confirmed on platform
   * opt-in, the candidate must still have whatsappOptIn for that number.
   */
  async isBlockedAtSendTime(phoneE164: string, consentBasis: string | null | undefined): Promise<boolean> {
    if (await this.isSuppressed(phoneE164)) return true;
    if (consentBasis !== 'PLATFORM_OPT_IN') return false;
    const variants = phoneLookupVariants(phoneE164);
    const candidate = await this.prisma.candidate.findFirst({
      where: { OR: [{ whatsappNumber: { in: variants } }, { user: { phone: { in: variants } } }] },
      select: { whatsappOptIn: true, whatsappNumber: true },
    });
    if (!candidate?.whatsappOptIn) return true;
    // Opt-in must still be tied to this number (not a different WhatsApp number on the same account).
    if (!candidate.whatsappNumber) return true;
    const parsed = normalizePhone(candidate.whatsappNumber);
    return !(parsed.ok && parsed.e164 === phoneE164);
  }

  /** Consent data for a set of E.164 numbers, fetched in bulk (a few queries per 500 numbers, not per row). */
  async buildLookups(phones: string[], defaultCountry = 'IN'): Promise<ConsentLookups> {
    const suppressed = new Set<string>();
    const candidates = new Map<string, CandidateConsentRecord>();

    for (let i = 0; i < phones.length; i += LOOKUP_CHUNK) {
      const chunk = phones.slice(i, i + LOOKUP_CHUNK);
      if (!chunk.length) continue;

      const suppressions = await this.prisma.whatsAppSuppression.findMany({
        where: { phoneE164: { in: chunk }, removedAt: null },
        select: { phoneE164: true },
      });
      for (const row of suppressions) suppressed.add(row.phoneE164);

      // Every stored spelling of each number -> its E.164 form.
      const variantToE164 = new Map<string, string>();
      for (const e164 of chunk) for (const variant of phoneLookupVariants(e164)) variantToE164.set(variant, e164);
      const variants = [...variantToE164.keys()];

      const found = await this.prisma.candidate.findMany({
        where: { OR: [{ whatsappNumber: { in: variants } }, { user: { phone: { in: variants } } }] },
        select: { id: true, whatsappOptIn: true, whatsappNumber: true, user: { select: { phone: true } } },
      });
      for (const candidate of found) {
        const resolve = (stored: string | null | undefined) => {
          if (!stored) return null;
          const digits = stored.replace(/\D/g, '');
          return variantToE164.get(stored) ?? variantToE164.get(digits) ?? variantToE164.get(`+${digits}`) ?? null;
        };
        const optInTarget = resolve(candidate.whatsappNumber);
        const loginTarget = resolve(candidate.user?.phone);
        for (const target of new Set([optInTarget, loginTarget])) {
          if (!target) continue;
          const existing = candidates.get(target);
          const record: CandidateConsentRecord = {
            candidateId: candidate.id,
            optedIn: candidate.whatsappOptIn,
            isOptInNumber: optInTarget === target,
          };
          // If several platform records share the number, one that genuinely opted in with it wins.
          if (!existing || (record.optedIn && record.isOptInNumber && !(existing.optedIn && existing.isOptInNumber))) {
            candidates.set(target, record);
          }
        }
      }
    }
    return { suppressed, candidates, ownBusinessNumber: this.ownBusinessNumber(defaultCountry) };
  }

  /** Inbound WhatsApp message: STOP-style keywords add the sender to the suppression list. */
  async handleInboundText(fromWaId: string | undefined, text: string | undefined): Promise<boolean> {
    if (!fromWaId || !isOptOutKeyword(text, OPT_OUT_KEYWORDS)) return false;
    const parsed = normalizePhone(`+${fromWaId.replace(/\D/g, '')}`);
    if (!parsed.ok) return false;
    try {
      await this.prisma.whatsAppSuppression.upsert({
        where: { phoneE164: parsed.e164 },
        create: { phoneE164: parsed.e164, reason: 'OPT_OUT_KEYWORD', source: 'WEBHOOK', note: 'Inbound opt-out keyword' },
        update: { removedAt: null, removedBy: null, reason: 'OPT_OUT_KEYWORD', source: 'WEBHOOK', note: 'Inbound opt-out keyword' },
      });
      // Keep the platform's own consent flag consistent with the opt-out.
      const variants = phoneLookupVariants(parsed.e164);
      const updated = await this.prisma.candidate.updateMany({
        where: { whatsappNumber: { in: variants }, whatsappOptIn: true },
        data: { whatsappOptIn: false },
      });
      await writeCampaignAudit(this.prisma, null, {
        action: 'WHATSAPP_OPT_OUT_RECEIVED',
        resourceType: 'WHATSAPP_SUPPRESSION',
        resourceId: parsed.e164,
        newValue: { candidatesUpdated: updated.count },
      });
      this.logger.log(JSON.stringify({ msg: 'whatsapp_opt_out', candidatesUpdated: updated.count }));
      return true;
    } catch (err) {
      this.logger.error(`Opt-out handling failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  async listSuppressions(query: { search?: string; page: number; pageSize: number }) {
    const where = {
      removedAt: null,
      ...(query.search ? { phoneE164: { contains: query.search.replace(/[^\d+]/g, '') } } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.whatsAppSuppression.count({ where }),
      this.prisma.whatsAppSuppression.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);
    return { total, items: rows };
  }

  async addSuppression(actor: ActorContext, phone: string, note?: string) {
    const parsed = normalizePhone(phone);
    if (!parsed.ok) throw new BadRequestException(parsed.detail);
    const row = await this.prisma.whatsAppSuppression.upsert({
      where: { phoneE164: parsed.e164 },
      create: { phoneE164: parsed.e164, reason: 'MANUAL', source: 'ADMIN', note: note?.slice(0, 300), createdBy: actor.id },
      update: { removedAt: null, removedBy: null, reason: 'MANUAL', source: 'ADMIN', note: note?.slice(0, 300), createdBy: actor.id },
    });
    await writeCampaignAudit(this.prisma, actor, {
      action: 'WHATSAPP_SUPPRESSION_ADDED',
      resourceType: 'WHATSAPP_SUPPRESSION',
      resourceId: row.id,
      newValue: { phone: parsed.e164 },
    });
    return row;
  }

  async removeSuppression(actor: ActorContext, id: string) {
    const existing = await this.prisma.whatsAppSuppression.findUnique({ where: { id } });
    if (!existing || existing.removedAt) throw new NotFoundException('Suppression entry not found.');
    const row = await this.prisma.whatsAppSuppression.update({
      where: { id },
      data: { removedAt: new Date(), removedBy: actor.id },
    });
    await writeCampaignAudit(this.prisma, actor, {
      action: 'WHATSAPP_SUPPRESSION_REMOVED',
      resourceType: 'WHATSAPP_SUPPRESSION',
      resourceId: id,
      oldValue: { phone: existing.phoneE164, reason: existing.reason },
    });
    return row;
  }
}
