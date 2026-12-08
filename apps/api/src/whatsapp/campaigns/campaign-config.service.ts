import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CAMPAIGN_SEND_DEFAULTS,
  CAMPAIGN_SETTING_KEYS,
  DEFAULT_COUNTRY,
  UNKNOWN_NUMBER_POLICIES,
  type UnknownNumberPolicy,
} from './campaign.constants';
import { isValidCountryCode } from './campaign-phone.util';

export type CampaignSettings = {
  enabled: boolean;
  unknownNumberPolicy: UnknownNumberPolicy;
  ratePerSecond: number;
  concurrency: number;
  maxAttempts: number;
  defaultCountry: string;
  batchSize: number;
};

export type ActorContext = {
  id: string;
  role?: string;
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
};

const BOUNDS = {
  ratePerSecond: { min: 1, max: 80 },
  concurrency: { min: 1, max: 20 },
  maxAttempts: { min: 1, max: 10 },
} as const;

function boundedInt(raw: string | number | undefined | null, fallback: number, min: number, max: number) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) return fallback;
  return Math.floor(value);
}

/** Appends a row to the central audit log. Failures never block the operation being audited. */
export async function writeCampaignAudit(
  prisma: PrismaService,
  actor: ActorContext | null,
  input: { action: string; resourceType: string; resourceId?: string | null; oldValue?: unknown; newValue?: unknown },
) {
  try {
    await prisma.auditLog.create({
      data: {
        userId: actor?.id ?? null,
        action: input.action,
        resourceType: input.resourceType,
        resourceId: input.resourceId ?? null,
        oldValue: input.oldValue == null ? null : JSON.stringify(input.oldValue),
        newValue: input.newValue == null ? null : JSON.stringify(input.newValue),
        ipAddress: actor?.ip ?? null,
        userAgent: actor?.userAgent?.slice(0, 300) ?? null,
        requestId: actor?.requestId ?? null,
      },
    });
  } catch {
    // Audit is best effort here; the caller's own success/failure is what matters to the admin.
  }
}

/**
 * Messaging configuration. Super Admin overrides live in platform_settings; environment variables
 * provide the defaults so nothing needs a deployment to be tuned.
 */
@Injectable()
export class CampaignConfigService {
  private cache: { at: number; value: CampaignSettings } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async getSettings(force = false): Promise<CampaignSettings> {
    if (!force && this.cache && Date.now() - this.cache.at < 15_000) return this.cache.value;
    const rows = await this.prisma.platformSetting.findMany({
      where: { key: { in: Object.values(CAMPAIGN_SETTING_KEYS) } },
    });
    const stored = new Map(rows.map((r) => [r.key, r.value]));
    const env = (name: string) => this.config.get<string>(name);

    const policyRaw = stored.get(CAMPAIGN_SETTING_KEYS.unknownNumberPolicy) ?? env('WHATSAPP_CAMPAIGN_UNKNOWN_NUMBER_POLICY');
    const countryRaw = stored.get(CAMPAIGN_SETTING_KEYS.defaultCountry) ?? env('WHATSAPP_CAMPAIGN_DEFAULT_COUNTRY');
    const enabledRaw = stored.get(CAMPAIGN_SETTING_KEYS.enabled) ?? env('WHATSAPP_CAMPAIGNS_ENABLED');

    const value: CampaignSettings = {
      enabled: enabledRaw == null || enabledRaw === '' ? true : enabledRaw === 'true',
      unknownNumberPolicy: UNKNOWN_NUMBER_POLICIES.includes(policyRaw as UnknownNumberPolicy)
        ? (policyRaw as UnknownNumberPolicy)
        : 'REQUIRE_PLATFORM_OPT_IN',
      ratePerSecond: boundedInt(
        stored.get(CAMPAIGN_SETTING_KEYS.ratePerSecond) ?? env('WHATSAPP_CAMPAIGN_RATE_PER_SEC'),
        CAMPAIGN_SEND_DEFAULTS.ratePerSecond,
        BOUNDS.ratePerSecond.min,
        BOUNDS.ratePerSecond.max,
      ),
      concurrency: boundedInt(
        stored.get(CAMPAIGN_SETTING_KEYS.concurrency) ?? env('WHATSAPP_CAMPAIGN_CONCURRENCY'),
        CAMPAIGN_SEND_DEFAULTS.concurrency,
        BOUNDS.concurrency.min,
        BOUNDS.concurrency.max,
      ),
      maxAttempts: boundedInt(
        stored.get(CAMPAIGN_SETTING_KEYS.maxAttempts) ?? env('WHATSAPP_CAMPAIGN_MAX_ATTEMPTS'),
        CAMPAIGN_SEND_DEFAULTS.maxAttempts,
        BOUNDS.maxAttempts.min,
        BOUNDS.maxAttempts.max,
      ),
      defaultCountry: countryRaw && isValidCountryCode(countryRaw) ? countryRaw.toUpperCase() : DEFAULT_COUNTRY,
      batchSize: boundedInt(env('WHATSAPP_CAMPAIGN_BATCH_SIZE'), CAMPAIGN_SEND_DEFAULTS.batchSize, 1, 500),
    };
    this.cache = { at: Date.now(), value };
    return value;
  }

  /** Super Admin only (enforced by the controller). */
  async update(actor: ActorContext, patch: Partial<Omit<CampaignSettings, 'batchSize'>>) {
    const writes: Array<[string, string]> = [];
    if (patch.enabled !== undefined) writes.push([CAMPAIGN_SETTING_KEYS.enabled, String(Boolean(patch.enabled))]);
    if (patch.unknownNumberPolicy !== undefined) {
      if (!UNKNOWN_NUMBER_POLICIES.includes(patch.unknownNumberPolicy)) {
        throw new BadRequestException('Unknown consent policy.');
      }
      writes.push([CAMPAIGN_SETTING_KEYS.unknownNumberPolicy, patch.unknownNumberPolicy]);
    }
    for (const key of ['ratePerSecond', 'concurrency', 'maxAttempts'] as const) {
      const value = patch[key];
      if (value === undefined) continue;
      const { min, max } = BOUNDS[key];
      if (!Number.isInteger(value) || value < min || value > max) {
        throw new BadRequestException(`${key} must be a whole number between ${min} and ${max}.`);
      }
      writes.push([CAMPAIGN_SETTING_KEYS[key], String(value)]);
    }
    if (patch.defaultCountry !== undefined) {
      if (!isValidCountryCode(patch.defaultCountry)) throw new BadRequestException('Default country must be an ISO 3166 alpha-2 code.');
      writes.push([CAMPAIGN_SETTING_KEYS.defaultCountry, patch.defaultCountry.toUpperCase()]);
    }
    const before = await this.getSettings(true);
    for (const [key, value] of writes) {
      await this.prisma.platformSetting.upsert({
        where: { key },
        create: { key, value, updatedBy: actor.id },
        update: { value, updatedBy: actor.id },
      });
    }
    const after = await this.getSettings(true);
    await writeCampaignAudit(this.prisma, actor, {
      action: 'WHATSAPP_CAMPAIGN_SETTINGS_UPDATED',
      resourceType: 'WHATSAPP_CAMPAIGN_SETTINGS',
      oldValue: before,
      newValue: after,
    });
    return after;
  }
}
