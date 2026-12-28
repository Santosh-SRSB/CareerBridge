import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { maskMobileNumber } from '@careerbridge/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../email.service';
import { AuthWhatsAppOtpSender } from './auth-whatsapp-otp.sender';
import { SmtpQuotaService } from './smtp-quota.service';
import {
  MAX_DELIVERY_ATTEMPTS_PER_CHANNEL,
  type WaterfallDeliveryChannel,
  type WaterfallDeliveryStatus,
  type WaterfallRequestResult,
} from './otp-waterfall.types';

type ChallengeRow = {
  id: string;
  phone: string;
  email: string | null;
  purpose: string;
};

@Injectable()
export class OtpWaterfallOrchestrator {
  private readonly logger = new Logger(OtpWaterfallOrchestrator.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly email: EmailService,
    private readonly smtpQuota: SmtpQuotaService,
    private readonly whatsappAuth: AuthWhatsAppOtpSender,
  ) {}

  isEnabled(): boolean {
    return String(this.config.get('AUTH_OTP_WATERFALL_ENABLED') || '').toLowerCase() === 'true';
  }

  maxAttemptsPerChannel(): number {
    const n = Number(this.config.get('AUTH_OTP_DELIVERY_ATTEMPTS_PER_CHANNEL') || MAX_DELIVERY_ATTEMPTS_PER_CHANNEL);
    return Number.isFinite(n) && n > 0 ? Math.min(n, 4) : 4;
  }

  /**
   * Deliver OTP for a new challenge. Conservative: on ambiguous/unknown provider outcome,
   * stop the waterfall for this request (do not blindly fan-out the same code).
   */
  async deliver(input: {
    challenge: ChallengeRow;
    otpCode: string;
    expiresIn: number;
    allowFirebaseFallback: boolean;
    revealDevOtp?: boolean;
  }): Promise<WaterfallRequestResult> {
    const max = this.maxAttemptsPerChannel();
    const email = input.challenge.email?.trim().toLowerCase() || '';
    const phone = input.challenge.phone?.trim() || '';

    // --- EMAIL ---
    if (email) {
      const canEmail = await this.smtpQuota.canInitiateOtpEmail();
      if (!canEmail) {
        this.logger.log(`Waterfall skip email (quota soft-stop) challenge=${input.challenge.id}`);
      } else {
        const emailResult = await this.tryChannel({
          challengeId: input.challenge.id,
          channel: 'EMAIL',
          max,
          send: async (attemptNo) => {
            try {
              await this.email.sendOtp(email, input.otpCode);
              return { ok: true as const, providerMessageId: null, attemptNo };
            } catch (err) {
              // Timeouts / unknown → UNKNOWN (do not continue waterfall)
              if (isAmbiguousSmtpError(err)) {
                return { ok: false as const, unknown: true, errorCode: 'SMTP_TIMEOUT', attemptNo };
              }
              return { ok: false as const, unknown: false, errorCode: 'SMTP_SEND_FAILED', attemptNo };
            }
          },
        });
        if (emailResult.kind === 'success') {
          return this.finish(input, 'EMAIL', 'INITIATED', emailResult.attemptNo, maskEmail(email));
        }
        if (emailResult.kind === 'unknown') {
          return this.finish(input, 'EMAIL', 'UNKNOWN', emailResult.attemptNo, maskEmail(email));
        }
      }
    }

    // --- WHATSAPP ---
    if (phone) {
      const waResult = await this.tryChannel({
        challengeId: input.challenge.id,
        channel: 'WHATSAPP',
        max,
        send: async (attemptNo) => {
          if (!this.whatsappAuth.isConfigured()) {
            return {
              ok: false as const,
              unknown: false,
              errorCode: 'WHATSAPP_AUTH_TEMPLATE_UNCONFIGURED',
              attemptNo,
            };
          }
          const sent = await this.whatsappAuth.sendAuthenticationOtp({
            to: phone,
            otp: input.otpCode,
            challengeId: input.challenge.id,
            attemptNo,
          });
          if (sent.ok) {
            return { ok: true as const, providerMessageId: sent.messageId, attemptNo };
          }
          if (
            sent.errorCode === 'WHATSAPP_GRAPH_UNKNOWN' ||
            (sent.errorCode === 'WHATSAPP_GRAPH_ERROR' && /timeout|network/i.test(sent.detail || ''))
          ) {
            return { ok: false as const, unknown: true, errorCode: sent.errorCode, attemptNo };
          }
          return { ok: false as const, unknown: false, errorCode: sent.errorCode, attemptNo };
        },
      });
      if (waResult.kind === 'success') {
        return this.finish(input, 'WHATSAPP', 'INITIATED', waResult.attemptNo, maskMobileNumber(phone));
      }
      if (waResult.kind === 'unknown') {
        return this.finish(input, 'WHATSAPP', 'UNKNOWN', waResult.attemptNo, maskMobileNumber(phone));
      }
    }

    // --- FIREBASE (when the caller allows SMS fallback) ---
    if (input.allowFirebaseFallback && phone) {
      try {
        await this.prisma.otpDeliveryAttempt.create({
          data: {
            otpRequestId: input.challenge.id,
            channel: 'FIREBASE',
            attemptNo: 1,
            status: 'PENDING',
            errorCode: 'CLIENT_FIREBASE_REQUIRED',
            idempotencyKey: `${input.challenge.id}:FIREBASE:1`,
          },
        });
      } catch {
        // Idempotent if already signalled
      }
      await this.prisma.otpRequest.update({
        where: { id: input.challenge.id },
        data: { activeDeliveryChannel: 'FIREBASE', deliveryStatus: 'FALLBACK' },
      });
      return {
        requestId: input.challenge.id,
        expiresIn: input.expiresIn,
        deliveryChannel: 'FIREBASE',
        deliveryStatus: 'FALLBACK',
        deliveryAttempt: 1,
        maskedDestination: maskMobileNumber(phone),
        firebaseRequired: true,
        ...(input.revealDevOtp ? { devOtp: input.otpCode } : {}),
      };
    }

    await this.prisma.otpRequest.update({
      where: { id: input.challenge.id },
      data: { deliveryStatus: 'FAILED' },
    });
    return {
      requestId: input.challenge.id,
      expiresIn: input.expiresIn,
      deliveryChannel: phone ? 'WHATSAPP' : 'EMAIL',
      deliveryStatus: 'FAILED',
      deliveryAttempt: max,
      maskedDestination: email ? maskEmail(email) : maskMobileNumber(phone),
      ...(input.revealDevOtp ? { devOtp: input.otpCode } : {}),
    };
  }

  private async finish(
    input: {
      challenge: ChallengeRow;
      otpCode: string;
      expiresIn: number;
      revealDevOtp?: boolean;
    },
    channel: WaterfallDeliveryChannel,
    status: WaterfallDeliveryStatus,
    attemptNo: number,
    maskedDestination?: string,
  ): Promise<WaterfallRequestResult> {
    await this.prisma.otpRequest.update({
      where: { id: input.challenge.id },
      data: { activeDeliveryChannel: channel, deliveryStatus: status },
    });
    return {
      requestId: input.challenge.id,
      expiresIn: input.expiresIn,
      deliveryChannel: channel,
      deliveryStatus: status,
      deliveryAttempt: attemptNo,
      maskedDestination,
      firebaseRequired: false,
      ...(input.revealDevOtp ? { devOtp: input.otpCode } : {}),
    };
  }

  /**
   * Delivery attempt state machine (conservative):
   * - SENT → success, never re-send
   * - FAILED → try next attemptNo
   * - PENDING / UNKNOWN / RESERVED → treat as ambiguous; never call the provider again for that attempt;
   *   stop the channel (do not fan-out). Operators reconcile via otp_delivery_attempts + provider consoles.
   * - Missing → create RESERVED, invoke provider once, then SENT | FAILED | UNKNOWN
   *
   * Quota: only a fresh attempt that reaches send() reserves SMTP; recovering RESERVED does not re-reserve.
   */
  private async tryChannel(input: {
    challengeId: string;
    channel: 'EMAIL' | 'WHATSAPP';
    max: number;
    send: (attemptNo: number) => Promise<
      | { ok: true; providerMessageId: string | null; attemptNo: number }
      | { ok: false; unknown: boolean; errorCode: string; attemptNo: number }
    >;
  }): Promise<{ kind: 'success' | 'exhausted' | 'unknown'; attemptNo: number }> {
    for (let attemptNo = 1; attemptNo <= input.max; attemptNo++) {
      const idempotencyKey = `${input.challengeId}:${input.channel}:${attemptNo}`;
      const existing = await this.prisma.otpDeliveryAttempt.findUnique({
        where: { idempotencyKey },
      });
      if (existing?.status === 'SENT') {
        return { kind: 'success', attemptNo };
      }
      if (existing && existing.status === 'FAILED') {
        continue;
      }
      if (
        existing &&
        (existing.status === 'PENDING' ||
          existing.status === 'UNKNOWN' ||
          existing.status === 'RESERVED' ||
          existing.status === 'TIMED_OUT')
      ) {
        // Never re-invoke the provider for an ambiguous / interrupted attempt.
        if (existing.status === 'RESERVED') {
          await this.prisma.otpDeliveryAttempt.updateMany({
            where: { idempotencyKey, status: 'RESERVED' },
            data: { status: 'UNKNOWN', errorCode: 'INTERRUPTED_BEFORE_CONFIRM' },
          });
        }
        this.logger.warn(
          `Delivery attempt left ambiguous challenge=${input.challengeId} channel=${input.channel} attempt=${attemptNo} status=${existing.status}`,
        );
        return { kind: 'unknown', attemptNo };
      }

      const claimed = await this.claimAttempt({
        challengeId: input.challengeId,
        channel: input.channel,
        attemptNo,
        idempotencyKey,
      });
      if (!claimed) {
        // Lost the create race — re-read and honour the winner's terminal/ambiguous state.
        continue;
      }

      const result = await input.send(attemptNo);
      if (result.ok) {
        await this.prisma.otpDeliveryAttempt.updateMany({
          where: { idempotencyKey },
          data: { status: 'SENT', providerMessageId: result.providerMessageId },
        });
        return { kind: 'success', attemptNo };
      }
      if (result.unknown) {
        await this.prisma.otpDeliveryAttempt.updateMany({
          where: { idempotencyKey },
          data: { status: 'UNKNOWN', errorCode: result.errorCode },
        });
        return { kind: 'unknown', attemptNo };
      }
      await this.prisma.otpDeliveryAttempt.updateMany({
        where: { idempotencyKey },
        data: { status: 'FAILED', errorCode: result.errorCode },
      });
    }
    return { kind: 'exhausted', attemptNo: input.max };
  }

  /** Insert RESERVED attempt; returns false if the idempotency key already exists. */
  private async claimAttempt(input: {
    challengeId: string;
    channel: WaterfallDeliveryChannel;
    attemptNo: number;
    idempotencyKey: string;
  }): Promise<boolean> {
    try {
      await this.prisma.otpDeliveryAttempt.create({
        data: {
          otpRequestId: input.challengeId,
          channel: input.channel,
          attemptNo: input.attemptNo,
          status: 'RESERVED',
          idempotencyKey: input.idempotencyKey,
        },
      });
      return true;
    } catch {
      return false;
    }
  }

}

function isAmbiguousSmtpError(err: unknown): boolean {
  const outer = err as { message?: string; code?: string; cause?: unknown } | undefined;
  const cause = outer?.cause as { message?: string; code?: string } | undefined;
  const detail = [outer?.code, outer?.message ?? String(err), cause?.code, cause?.message]
    .filter(Boolean)
    .join(' ');
  return /timeout|timed out|etimedout|econnreset|esocket|socket hang up|aborted|connection closed unexpectedly/i.test(
    detail,
  );
}

function maskEmail(email: string) {
  const [user, domain] = email.split('@');
  if (!user || !domain) return '***';
  const visible = user.slice(0, Math.min(2, user.length));
  return `${visible}***@${domain}`;
}
