import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';

export type AuthWhatsAppOtpSendResult =
  | { ok: true; messageId: string | null; recordId: string }
  | { ok: false; errorCode: string; detail?: string };

/**
 * Dedicated WhatsApp Authentication OTP sender.
 * Does not use interview / campaign / marketing template helpers.
 * Never logs OTP plaintext.
 *
 * Meta AUTHENTICATION template must be approved externally. Component layout is taken only from
 * WHATSAPP_TEMPLATE_AUTH_OTP_COMPONENTS_JSON (see docs). Without that config, no Graph send occurs.
 */
@Injectable()
export class AuthWhatsAppOtpSender {
  private readonly logger = new Logger(AuthWhatsAppOtpSender.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  isConfigured(): boolean {
    const token = this.config.get<string>('WHATSAPP_ACCESS_TOKEN') || '';
    const phoneId = this.config.get<string>('WHATSAPP_PHONE_NUMBER_ID') || '';
    const template = this.config.get<string>('WHATSAPP_TEMPLATE_AUTH_OTP') || '';
    const components = (this.config.get<string>('WHATSAPP_TEMPLATE_AUTH_OTP_COMPONENTS_JSON') || '').trim();
    return Boolean(token && phoneId && template && components);
  }

  /**
   * Sends an AUTHENTICATION template using the configured component JSON.
   * Placeholders of "{{otp}}" in the JSON are replaced with the OTP at send time (never logged).
   */
  async sendAuthenticationOtp(input: {
    to: string;
    otp: string;
    challengeId: string;
    attemptNo: number;
  }): Promise<AuthWhatsAppOtpSendResult> {
    const templateName = (this.config.get<string>('WHATSAPP_TEMPLATE_AUTH_OTP') || '').trim();
    if (!this.isConfigured()) {
      return {
        ok: false,
        errorCode: 'WHATSAPP_AUTH_TEMPLATE_UNCONFIGURED',
        detail:
          'Requires WHATSAPP_TEMPLATE_AUTH_OTP, WHATSAPP_TEMPLATE_AUTH_OTP_COMPONENTS_JSON, and Graph credentials',
      };
    }

    const to = toWaId(input.to);
    if (!to) {
      return { ok: false, errorCode: 'INVALID_PHONE' };
    }

    const language =
      this.config.get<string>('WHATSAPP_TEMPLATE_AUTH_LANGUAGE') ||
      this.config.get<string>('WHATSAPP_TEMPLATE_LANGUAGE') ||
      'en';

    let components: unknown[];
    try {
      const raw = (this.config.get<string>('WHATSAPP_TEMPLATE_AUTH_OTP_COMPONENTS_JSON') || '').trim();
      const substituted = raw.split('{{otp}}').join(input.otp);
      const parsed = JSON.parse(substituted) as unknown;
      if (!Array.isArray(parsed)) {
        return { ok: false, errorCode: 'WHATSAPP_AUTH_TEMPLATE_INVALID', detail: 'components must be a JSON array' };
      }
      components = parsed;
    } catch {
      return { ok: false, errorCode: 'WHATSAPP_AUTH_TEMPLATE_INVALID', detail: 'components JSON parse failed' };
    }

    const payload = {
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: {
        name: templateName,
        language: { code: language },
        components,
      },
    };

    const record = await this.prisma.whatsAppMessage.create({
      data: {
        toPhone: to,
        fromPhone: this.config.get<string>('WHATSAPP_DISPLAY_PHONE') || null,
        messageType: 'auth_otp',
        templateName,
        direction: 'OUTBOUND',
        status: 'QUEUED',
        payloadJson: redactAuthPayload(payload),
      },
    });

    const result = await this.graphPost(
      `/${this.config.get<string>('WHATSAPP_PHONE_NUMBER_ID')}/messages`,
      payload,
    );

    if (!result.ok) {
      await this.prisma.whatsAppMessage
        .update({
          where: { id: record.id },
          data: { status: 'FAILED', errorJson: sanitizeErrorJson(result.data) },
        })
        .catch(() => undefined);
      this.logger.warn(
        `Auth WhatsApp OTP send failed for challenge=${input.challengeId} attempt=${input.attemptNo}`,
      );
      return {
        ok: false,
        errorCode: result.ambiguous ? 'WHATSAPP_GRAPH_UNKNOWN' : 'WHATSAPP_GRAPH_ERROR',
        detail: summarizeGraphError(result.data),
      };
    }

    const wamid =
      (result.data as { messages?: Array<{ id?: string }> })?.messages?.[0]?.id || null;
    // Graph already accepted the message; a bookkeeping failure must not look like a failed send.
    await this.prisma.whatsAppMessage
      .update({
        where: { id: record.id },
        data: { status: 'SENT', whatsappMessageId: wamid, sentAt: new Date() },
      })
      .catch(() => undefined);
    this.logger.log(
      `Auth WhatsApp OTP accepted by Graph challenge=${input.challengeId} attempt=${input.attemptNo}`,
    );
    return { ok: true, messageId: wamid, recordId: record.id };
  }

  private async graphPost(path: string, body: Record<string, unknown>) {
    const token = this.config.get<string>('WHATSAPP_ACCESS_TOKEN', '');
    const version = this.config.get<string>('WHATSAPP_API_VERSION', 'v21.0');
    if (!token) {
      return {
        ok: false as const,
        ambiguous: false,
        data: { error: { message: 'WHATSAPP_ACCESS_TOKEN missing' } },
      };
    }
    const url = `https://graph.facebook.com/${version}${path}`;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
      });
      const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok) {
        this.logger.error(`WhatsApp Auth Graph POST ${path} failed (status=${response.status})`);
        // A 5xx can arrive after Meta accepted the message.
        return { ok: false as const, ambiguous: response.status >= 500, data };
      }
      return { ok: true as const, data };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Network error';
      this.logger.error(`WhatsApp Auth Graph network error: ${message}`);
      const causeCode = (err as { cause?: { code?: string } } | undefined)?.cause?.code || '';
      return {
        ok: false as const,
        // Only failures that happen before a connection exists are definite non-sends.
        ambiguous: !PRE_CONNECT_ERRORS.has(causeCode),
        data: { error: { message } },
      };
    }
  }
}

const GRAPH_TIMEOUT_MS = 10_000;
const PRE_CONNECT_ERRORS = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']);

function toWaId(phone: string) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits || '';
}

function redactAuthPayload(payload: Record<string, unknown>) {
  return JSON.stringify(payload, (key, value) => {
    if (key === 'text' && typeof value === 'string' && /^\d{4,8}$/.test(value)) {
      return '[redacted-otp]';
    }
    if (key === 'parameters' && Array.isArray(value)) {
      return value.map((item) => {
        if (item && typeof item === 'object' && 'text' in item) {
          return { ...item, text: '[redacted-otp]' };
        }
        return item;
      });
    }
    return value;
  });
}

function sanitizeErrorJson(data: unknown) {
  const raw = JSON.stringify(data ?? {});
  return raw.length > 2000 ? `${raw.slice(0, 2000)}…` : raw;
}

function summarizeGraphError(data: unknown) {
  if (!data || typeof data !== 'object') return 'unknown';
  const err = (data as { error?: { code?: number | string; message?: string } }).error;
  if (!err) return 'unknown';
  return `${err.code ?? ''}:${(err.message || '').slice(0, 120)}`;
}
