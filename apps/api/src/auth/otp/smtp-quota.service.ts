import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { aiUsageDayStart } from '@careerbridge/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { formatIstDayKey } from './smtp-day-key';

export type SmtpReserveKind = 'otp' | 'transactional';

export type SmtpReserveResult =
  | { outcome: 'allowed'; reservedCount: number; dayIst: Date }
  | { outcome: 'soft_stop'; reservedCount: number; dayIst: Date }
  | { outcome: 'hard_limit'; reservedCount: number; dayIst: Date };

/**
 * Application-level CareerBridge SMTP counter (IST midnight buckets).
 * Observes all sends that go through EmailService.sendMail.
 * Does NOT measure mail sent outside CareerBridge on the same mailbox.
 *
 * OTP blocking (soft-stop / hard-limit) applies only when AUTH_OTP_WATERFALL_ENABLED=true.
 * When the flag is false, OTP sends still increment the counter (accounting) but are never blocked.
 * Transactional mail always increments and is never blocked.
 *
 * day_ist binding uses an explicit naive timestamp literal (formatIstDayKey), not session TZ.
 */
@Injectable()
export class SmtpQuotaService {
  private readonly logger = new Logger(SmtpQuotaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  waterfallEnabled(): boolean {
    return String(this.config.get('AUTH_OTP_WATERFALL_ENABLED') || '').toLowerCase() === 'true';
  }

  softStop(): number {
    return Number(this.config.get('AUTH_EMAIL_DAILY_SOFT_STOP') || 450);
  }

  hardLimit(): number {
    return Number(this.config.get('AUTH_EMAIL_DAILY_LIMIT') || 500);
  }

  dayIst(now = new Date()): Date {
    return aiUsageDayStart(now);
  }

  async currentReserved(now = new Date()): Promise<number> {
    const dayIst = this.dayIst(now);
    const dayKey = formatIstDayKey(dayIst);
    const rows = await this.prisma.$queryRaw<Array<{ reserved_count: number }>>`
      SELECT "reserved_count"
      FROM "otp_email_daily_counters"
      WHERE "day_ist" = ${dayKey}::timestamp
      LIMIT 1
    `;
    return rows.length ? Number(rows[0].reserved_count) : 0;
  }

  /**
   * Whether waterfall routing may initiate an OTP email (flag on + under soft-stop).
   * When the flag is off, always true so legacy OTP email is preserved.
   */
  async canInitiateOtpEmail(now = new Date()): Promise<boolean> {
    if (!this.waterfallEnabled()) return true;
    const reserved = await this.currentReserved(now);
    return reserved < this.softStop();
  }

  /**
   * Reserve one SMTP send unit.
   * - transactional: always increment; never blocks.
   * - otp + flag off: always increment; never blocks (legacy delivery preserved).
   * - otp + flag on: conditional increment under soft-stop; soft_stop/hard_limit block OTP send.
   */
  async reserve(kind: SmtpReserveKind, now = new Date()): Promise<SmtpReserveResult> {
    const dayIst = this.dayIst(now);
    const soft = this.softStop();
    const hard = this.hardLimit();

    if (kind === 'transactional' || (kind === 'otp' && !this.waterfallEnabled())) {
      const reservedCount = await this.incrementUnconditional(dayIst);
      return { outcome: 'allowed', reservedCount, dayIst };
    }

    const reserved = await this.currentReserved(now);
    if (reserved >= hard) {
      return { outcome: 'hard_limit', reservedCount: reserved, dayIst };
    }
    if (reserved >= soft) {
      return { outcome: 'soft_stop', reservedCount: reserved, dayIst };
    }

    const updated = await this.incrementOtpIfUnder(dayIst, soft);
    if (updated == null) {
      const after = await this.currentReserved(now);
      if (after >= hard) return { outcome: 'hard_limit', reservedCount: after, dayIst };
      return { outcome: 'soft_stop', reservedCount: after, dayIst };
    }
    return { outcome: 'allowed', reservedCount: updated, dayIst };
  }

  async confirmSuccess(dayIst: Date): Promise<void> {
    const dayKey = formatIstDayKey(dayIst);
    try {
      await this.prisma.$executeRaw`
        UPDATE "otp_email_daily_counters"
        SET "confirmed_count" = "confirmed_count" + 1,
            "updated_at" = CLOCK_TIMESTAMP()
        WHERE "day_ist" = ${dayKey}::timestamp
      `;
    } catch (err) {
      this.logger.warn(
        `SMTP quota confirm failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async incrementUnconditional(dayIst: Date): Promise<number> {
    const dayKey = formatIstDayKey(dayIst);
    const rows = await this.prisma.$queryRaw<Array<{ reserved_count: number }>>`
      INSERT INTO "otp_email_daily_counters" ("day_ist", "reserved_count", "confirmed_count", "updated_at")
      VALUES (${dayKey}::timestamp, 1, 0, CLOCK_TIMESTAMP())
      ON CONFLICT ("day_ist") DO UPDATE
      SET "reserved_count" = "otp_email_daily_counters"."reserved_count" + 1,
          "updated_at" = CLOCK_TIMESTAMP()
      RETURNING "reserved_count"
    `;
    return Number(rows[0]?.reserved_count ?? 1);
  }

  private async incrementOtpIfUnder(dayIst: Date, softStop: number): Promise<number | null> {
    const dayKey = formatIstDayKey(dayIst);
    await this.prisma.$executeRaw`
      INSERT INTO "otp_email_daily_counters" ("day_ist", "reserved_count", "confirmed_count", "updated_at")
      VALUES (${dayKey}::timestamp, 0, 0, CLOCK_TIMESTAMP())
      ON CONFLICT ("day_ist") DO NOTHING
    `;
    const rows = await this.prisma.$queryRaw<Array<{ reserved_count: number }>>`
      UPDATE "otp_email_daily_counters"
      SET "reserved_count" = "reserved_count" + 1,
          "updated_at" = CLOCK_TIMESTAMP()
      WHERE "day_ist" = ${dayKey}::timestamp
        AND "reserved_count" < ${softStop}
      RETURNING "reserved_count"
    `;
    if (!rows.length) return null;
    return Number(rows[0].reserved_count);
  }
}
