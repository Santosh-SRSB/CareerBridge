import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsAppEventLog } from './whatsapp.event-log';
import {
  buildCancellationText,
  buildConfirmationText,
  buildInvitationText,
  buildReminderText,
  cancellationTemplateParams,
  confirmationTemplateParams,
  confirmPayload,
  feedbackTemplateParams,
  buildJobInviteText,
  invitationCompanyName,
  invitationTemplateParams,
  isTemplateRejection,
  jobInviteTemplateParams,
  meetingLinkTemplateParams,
  REMINDER_LOGICAL_TEMPLATE,
  reminderTemplateParams,
  SERVICE_WINDOW_MS,
  SERVICE_WINDOW_SAFETY_MS,
  RESCHEDULE_BUTTON_TEXT,
  RESCHEDULE_REQUEST_TEXT,
  reschedulePayload,
  resolveTemplateName,
  startPayload,
  uniqueButtonTitles,
  parseInteractivePayload as parseWaInteractivePayload,
} from './whatsapp.templates';
import {
  isOwnBusinessNumber,
  isWhatsAppSendConfigured,
  signatureModeLabel,
  validateWhatsAppSignature,
} from './whatsapp-signature.util';
import type {
  ReminderKind,
  WhatsAppTemplateName,
  WhatsAppWebhookBody,
} from './whatsapp.types';
import { judgeTemplateUrl, type TemplateUrlVerdict } from './whatsapp-template-url.util';
import { candidateRescheduleUrl } from '../common/web/public-web-url';
import { RESCHEDULE_FLOW_CTA, RESCHEDULE_FLOW_SCREEN } from './whatsapp-flow.util';
import {
  idempotencyKeyFor,
  isUniqueViolation,
  judgeExistingClaim,
  type ExistingClaim,
} from './whatsapp-idempotency.util';
import { canTransition, statusesBelow, storedStatusFromMeta, type StoredDeliveryStatus } from './whatsapp-delivery.util';

/** Flow tokens authorise a Flow submission; they are not kept in the message log. */
function payloadForStorage(payload: Record<string, unknown>) {
  return JSON.stringify(payload, (key, value) => (key === 'flow_token' ? '[redacted]' : value));
}

/** Meta normally answers in well under a second; a hung socket must not block a worker forever. */
const GRAPH_TIMEOUT_MS = 15_000;
/** How many times an expired idempotency claim is retired and re-claimed before giving up. */
const MAX_CLAIM_ATTEMPTS = 3;

/**
 * How a send ended. Only 'rejected' (a definite refusal) is safe to answer with a different message.
 *  - accepted    Meta accepted the request (this is acceptance, not delivery)
 *  - rejected    Meta (or a local rule) definitely refused it; nothing was sent
 *  - ambiguous   the request may have reached Meta (timeout / network / 5xx); outcome unknown
 *  - duplicate   an identical message is already in flight, accepted or unconfirmed; nothing was sent
 *  - unavailable duplicate protection could not be established (database error); nothing was sent
 */
export type SendOutcome = 'accepted' | 'rejected' | 'ambiguous' | 'duplicate' | 'unavailable';

function digitsOnly(phone: string) {
  return phone.replace(/\D/g, '');
}

function toWaId(phone: string) {
  const digits = digitsOnly(phone);
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

/** Recipient shown in the admin event log / logs: never the full number. */
export function maskPhone(phone: string) {
  const digits = digitsOnly(phone);
  return digits.length >= 4 ? `***${digits.slice(-2)}` : '***';
}

@Injectable()
export class WhatsAppService {
  private readonly logger = new Logger(WhatsAppService.name);
  readonly events = new WhatsAppEventLog();

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  getConnectionStatus() {
    const accessToken = Boolean(this.config.get<string>('WHATSAPP_ACCESS_TOKEN'));
    const phoneNumberId = Boolean(this.config.get<string>('WHATSAPP_PHONE_NUMBER_ID'));
    const verifyToken = Boolean(this.config.get<string>('WHATSAPP_VERIFY_TOKEN'));
    const appSecret = Boolean(this.config.get<string>('WHATSAPP_APP_SECRET'));
    const businessAccountId = Boolean(this.config.get<string>('WHATSAPP_BUSINESS_ACCOUNT_ID'));
    const requireSignature = this.config.get<string>('WHATSAPP_REQUIRE_SIGNATURE') === 'true';
    const requireOptIn = this.config.get<string>('WHATSAPP_REQUIRE_OPT_IN') === 'true';
    const configured = isWhatsAppSendConfigured({ accessToken, phoneNumberId, verifyToken });
    const signatureReady = appSecret || !requireSignature;
    return {
      configured,
      accessToken,
      phoneNumberId,
      verifyToken,
      appSecret,
      businessAccountId,
      requireSignature,
      signatureEnforced: appSecret || requireSignature,
      requireOptIn: true,
      requireOptInEnv: requireOptIn,
      signatureReady,
      signatureMode: signatureModeLabel(requireSignature, appSecret),
      apiVersion: this.config.get<string>('WHATSAPP_API_VERSION', 'v21.0'),
      webhookPath: '/api/v1/whatsapp/webhook',
      webhookAliasPath: '/api/v1/webhooks/whatsapp',
      graphBase: `https://graph.facebook.com/${this.config.get<string>('WHATSAPP_API_VERSION', 'v21.0')}`,
    };
  }

  verifyWebhook(mode: string | undefined, token: string | undefined, challenge: string | undefined) {
    const expectedToken = this.config.get<string>('WHATSAPP_VERIFY_TOKEN', '');
    if (!expectedToken) {
      this.logger.error('WHATSAPP_VERIFY_TOKEN is not set');
      return null;
    }
    if (mode !== 'subscribe' || token !== expectedToken || !challenge) {
      this.logger.warn('WhatsApp webhook verification failed');
      return null;
    }
    this.logger.log('WhatsApp webhook verified successfully');
    this.events.push({ kind: 'CONNECTION', summary: 'Webhook verified by Meta' });
    return challenge;
  }

  /**
   * Meta webhook HMAC (x-hub-signature-256).
   * - WHATSAPP_APP_SECRET set (Secret Manager → Cloud Run env): signature always verified
   * - WHATSAPP_REQUIRE_SIGNATURE=true without the secret: every webhook rejected
   * - neither: unsigned payloads accepted (local DEV only)
   */
  validateSignature(rawBody: Buffer | string | undefined, signatureHeader: string | undefined) {
    const requireSignature = this.config.get<string>('WHATSAPP_REQUIRE_SIGNATURE') === 'true';
    const appSecret = this.config.get<string>('WHATSAPP_APP_SECRET', '') || '';
    if (requireSignature && !appSecret) {
      this.logger.error('WHATSAPP_REQUIRE_SIGNATURE=true but WHATSAPP_APP_SECRET is empty');
    }
    return validateWhatsAppSignature({
      requireSignature,
      appSecret,
      rawBody,
      signatureHeader,
    });
  }

  async testConnection() {
    const status = this.getConnectionStatus();
    if (!status.configured) {
      this.events.push({
        kind: 'ERROR',
        summary: 'Meta API not fully configured',
        detail: status,
      });
      return { ok: false, status, message: 'WhatsApp is not fully configured on the server. Complete the WhatsApp setup and try again.' };
    }
    const phoneNumberId = this.config.get<string>('WHATSAPP_PHONE_NUMBER_ID')!;
    const result = await this.graphGet(`/${phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`);
    this.events.push({
      kind: result.ok ? 'CONNECTION' : 'ERROR',
      summary: result.ok ? 'Meta API Connected' : 'Meta API connection failed',
      detail: result.data,
    });
    return { ok: result.ok, status, data: result.data };
  }

  async sendText(input: {
    to: string;
    body: string;
    candidateId?: string;
    interviewId?: string;
    messageType?: string;
  }) {
    const to = toWaId(input.to);
    const payload = {
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { preview_url: false, body: input.body },
    };
    return this.sendAndPersist({
      to,
      candidateId: input.candidateId,
      interviewId: input.interviewId,
      messageType: input.messageType || 'text',
      templateName: null,
      payload,
    });
  }

  async sendInteractiveButtons(input: {
    to: string;
    body: string;
    buttons: Array<{ id: string; title: string }>;
    candidateId?: string;
    interviewId?: string;
    messageType?: string;
  }) {
    const to = toWaId(input.to);
    const picked = input.buttons.slice(0, 3);
    const titles = uniqueButtonTitles(picked.map((button) => button.title));
    const buttons = picked.map((button, index) => ({
      type: 'reply',
      reply: { id: button.id.slice(0, 256), title: titles[index] },
    }));
    const payload = {
      messaging_product: 'whatsapp',
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: input.body.slice(0, 1024) },
        action: { buttons },
      },
    };
    return this.sendAndPersist({
      to,
      candidateId: input.candidateId,
      interviewId: input.interviewId,
      messageType: input.messageType || 'interactive_buttons',
      templateName: null,
      payload,
    });
  }

  async sendTemplate(input: {
    to: string;
    logicalTemplate: WhatsAppTemplateName;
    bodyParams?: string[];
    /** Dynamic suffix for the template's first URL button (Meta `{{1}}` at the end of the URL). */
    urlButtonSuffix?: string;
    candidateId?: string;
    interviewId?: string;
    languageCode?: string;
    messageType?: string;
  }) {
    const to = toWaId(input.to);
    const templateName = resolveTemplateName(input.logicalTemplate);
    if (input.urlButtonSuffix) {
      // The button's base URL is fixed inside the approved template, not read from this server's
      // environment: confirm it points at THIS environment's website before a candidate gets it.
      const verdict = await this.verifyTemplateUrlTarget(templateName, input.languageCode);
      if (!verdict.ok) {
        this.logger.error(`Template ${templateName} not sent: button URL not verified (${verdict.reason})`);
        this.events.push({
          kind: 'ERROR',
          summary: `Template ${templateName} blocked: button URL not verified (${verdict.reason})`,
        });
        return {
          ok: false as const,
          messageId: null as string | null,
          recordId: null as string | null,
          error: { error: { code: 'TEMPLATE_URL_UNVERIFIED', message: verdict.reason } } as unknown,
          outcome: 'rejected' as SendOutcome,
        };
      }
    }
    const components: Array<Record<string, unknown>> = [];
    if (input.bodyParams?.length) {
      components.push({
        type: 'body',
        parameters: input.bodyParams.map((text) => ({ type: 'text', text })),
      });
    }
    if (input.urlButtonSuffix) {
      components.push({
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: input.urlButtonSuffix }],
      });
    }
    const payload = {
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: {
        name: templateName,
        language: { code: input.languageCode || this.config.get('WHATSAPP_TEMPLATE_LANGUAGE', 'en') },
        ...(components.length ? { components } : {}),
      },
    };
    return this.sendAndPersist({
      to,
      candidateId: input.candidateId,
      interviewId: input.interviewId,
      messageType: input.messageType || 'template',
      templateName,
      payload,
    });
  }

  /** Interactive message with a single URL button (allowed only inside the 24-hour service window). */
  async sendCtaUrl(input: {
    to: string;
    body: string;
    displayText: string;
    url: string;
    candidateId?: string;
    interviewId?: string;
    messageType?: string;
  }) {
    const to = toWaId(input.to);
    const payload = {
      messaging_product: 'whatsapp',
      to,
      type: 'interactive',
      interactive: {
        type: 'cta_url',
        body: { text: input.body.slice(0, 1024) },
        action: {
          name: 'cta_url',
          parameters: { display_text: input.displayText.slice(0, 20), url: input.url },
        },
      },
    };
    return this.sendAndPersist({
      to,
      candidateId: input.candidateId,
      interviewId: input.interviewId,
      messageType: input.messageType || 'interactive_cta_url',
      templateName: null,
      payload,
    });
  }

  /**
   * "Choose Another Time" → CareerBridge availability form. Never includes meeting details.
   * Interactive first (the candidate just tapped, so the service window is open); the approved
   * `interview_reschedule` template is the fallback outside the window.
   */
  async sendRescheduleRequestLink(input: {
    to: string;
    interviewId: string;
    url: string;
    candidateId?: string;
  }) {
    const messageType = 'interview_reschedule_link';
    const interactive = await this.sendCtaUrl({
      to: input.to,
      body: RESCHEDULE_REQUEST_TEXT,
      displayText: RESCHEDULE_BUTTON_TEXT,
      url: input.url,
      candidateId: input.candidateId,
      interviewId: input.interviewId,
      messageType,
    });
    // Interactive link failed: the template is the fallback — but only after a DEFINITE refusal. An
    // unconfirmed or duplicate send may already have reached the candidate, and an `unavailable`
    // (duplicate protection down) must not be worked around with a second message. The template
    // itself is blocked unless its button URL is verified to point at this environment's website.
    if (interactive.ok || interactive.outcome !== 'rejected') return interactive;
    return this.sendTemplate({
      to: input.to,
      logicalTemplate: 'INTERVIEW_RESCHEDULE',
      urlButtonSuffix: input.interviewId,
      candidateId: input.candidateId,
      interviewId: input.interviewId,
      messageType,
    });
  }

  /**
   * Interactive WhatsApp Flow (date picker + From/Until selectors) for "Choose Another Time".
   * Same messageType as the website link, so one reschedule request still yields one message.
   */
  async sendRescheduleFlow(input: {
    to: string;
    interviewId: string;
    flowId: string;
    flowToken: string;
    screenData: Record<string, string>;
    body?: string;
    candidateId?: string;
  }) {
    const to = toWaId(input.to);
    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'interactive',
      interactive: {
        type: 'flow',
        body: { text: (input.body || RESCHEDULE_REQUEST_TEXT).slice(0, 1024) },
        action: {
          name: 'flow',
          parameters: {
            flow_message_version: '3',
            flow_token: input.flowToken,
            flow_id: input.flowId,
            flow_cta: RESCHEDULE_FLOW_CTA,
            flow_action: 'navigate',
            flow_action_payload: { screen: RESCHEDULE_FLOW_SCREEN, data: input.screenData },
          },
        },
      },
    };
    return this.sendAndPersist({
      to,
      candidateId: input.candidateId,
      interviewId: input.interviewId,
      messageType: 'interview_reschedule_link',
      templateName: null,
      payload,
    });
  }

  async sendInterviewInvitation(input: {
    to: string;
    candidateName: string;
    jobTitle: string;
    /** Display name of the employer that owns the interview's job. */
    companyName: string | null | undefined;
    scheduledAt: Date;
    durationMin: number;
    interviewId: string;
    candidateId?: string;
    timeZone?: string;
    preferTemplate?: boolean;
  }) {
    const text = buildInvitationText(input);
    const interactive = () =>
      this.sendInteractiveButtons({
        to: input.to,
        body: text,
        candidateId: input.candidateId,
        interviewId: input.interviewId,
        messageType: 'interview_invitation',
        buttons: [
          { id: confirmPayload(input.interviewId), title: 'Confirm Interview' },
          { id: reschedulePayload(input.interviewId), title: 'Choose Another Time' },
        ],
      });
    if (input.preferTemplate || this.config.get('WHATSAPP_USE_TEMPLATES') === 'true') {
      return this.sendWithTemplateFallback(input.to, interactive, () =>
        this.sendTemplate({
          to: input.to,
          logicalTemplate: 'INTERVIEW_INVITATION',
          bodyParams: invitationTemplateParams(input),
          candidateId: input.candidateId,
          interviewId: input.interviewId,
          messageType: 'interview_invitation',
        }),
      );
    }
    return interactive();
  }

  /**
   * Whether WhatsApp currently allows a free-form message to this number: true when the candidate
   * wrote to us within the last 24 hours (a button tap counts). `null` = could not be determined.
   */
  async hasOpenServiceWindow(to: string): Promise<boolean | null> {
    try {
      const wa = toWaId(to);
      const last = await this.prisma.whatsAppMessage.findFirst({
        where: { direction: 'INBOUND', fromPhone: { in: [wa, `+${wa}`] } },
        orderBy: { createdAt: 'desc' },
        select: { sentAt: true, createdAt: true },
      });
      if (!last) return false;
      const at = (last.sentAt ?? last.createdAt).getTime();
      return Date.now() - at < SERVICE_WINDOW_MS - SERVICE_WINDOW_SAFETY_MS;
    } catch (err) {
      this.logger.warn(`Service-window lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * System-initiated messages go out as the approved template first: it is delivered at any time,
   * with fixed wording. The free-form message is a safety net used ONLY when all of these hold:
   *  1. Meta definitively refused the template (not approved / paused / disabled / bad parameters) —
   *     so nothing was sent and the fallback cannot duplicate it;
   *  2. the 24-hour window is positively confirmed open (candidate wrote within the last 24h).
   * Rate limits, outages, timeouts, 5xx, an unknown window and duplicates never trigger a fallback.
   */
  private async sendWithTemplateFallback<T extends { ok: boolean; outcome?: SendOutcome; error?: unknown }>(
    to: string,
    freeForm: () => Promise<T>,
    template: () => Promise<T>,
  ): Promise<T> {
    const viaTemplate = await template();
    if (viaTemplate.ok) return viaTemplate;

    if (viaTemplate.outcome !== 'rejected' || !isTemplateRejection(viaTemplate.error)) {
      this.logger.warn(
        `WhatsApp template send not delivered (outcome=${viaTemplate.outcome ?? 'unknown'}); no free-form fallback`,
      );
      return viaTemplate;
    }
    const open = await this.hasOpenServiceWindow(to);
    if (open !== true) {
      this.logger.warn(
        `WhatsApp template refused and the 24-hour window is ${open === false ? 'closed' : 'unknown'}; no free-form fallback`,
      );
      return viaTemplate;
    }
    const viaText = await freeForm();
    return viaText.ok ? viaText : viaTemplate;
  }

  async sendInterviewConfirmation(input: {
    to: string;
    candidateName: string;
    scheduledAt: Date;
    interviewId: string;
    candidateId?: string;
    timeZone?: string;
    meetingUrl?: string | null;
  }) {
    const messageType = 'interview_confirmation';
    return this.sendWithTemplateFallback(
      input.to,
      () =>
        this.sendText({
          to: input.to,
          body: buildConfirmationText(input),
          candidateId: input.candidateId,
          interviewId: input.interviewId,
          messageType,
        }),
      () =>
        this.sendTemplate({
          to: input.to,
          logicalTemplate: 'INTERVIEW_CONFIRMATION',
          bodyParams: confirmationTemplateParams(input),
          candidateId: input.candidateId,
          interviewId: input.interviewId,
          messageType,
        }),
    );
  }

  /** Meeting link after the invitation: the candidate has not replied yet, so this is usually a template. */
  async sendMeetingLink(input: {
    to: string;
    candidateName: string;
    jobTitle: string;
    companyName: string | null | undefined;
    meetingUrl: string;
    candidateId?: string;
    interviewId?: string;
  }) {
    const messageType = 'interview_meeting_link';
    return this.sendWithTemplateFallback(
      input.to,
      () =>
        this.sendText({
          to: input.to,
          body: `Meeting link: ${input.meetingUrl}`,
          candidateId: input.candidateId,
          interviewId: input.interviewId,
          messageType,
        }),
      () =>
        this.sendTemplate({
          to: input.to,
          logicalTemplate: 'INTERVIEW_MEETING_LINK',
          bodyParams: meetingLinkTemplateParams(input),
          candidateId: input.candidateId,
          interviewId: input.interviewId,
          messageType,
        }),
    );
  }

  async sendInterviewCancellation(input: {
    to: string;
    candidateName: string;
    jobTitle: string;
    companyName: string | null | undefined;
    scheduledAt: Date;
    timeZone?: string;
    candidateId?: string;
    interviewId?: string;
  }) {
    const messageType = 'interview_cancelled';
    return this.sendWithTemplateFallback(
      input.to,
      () =>
        this.sendText({
          to: input.to,
          body: buildCancellationText(input),
          candidateId: input.candidateId,
          interviewId: input.interviewId,
          messageType,
        }),
      () =>
        this.sendTemplate({
          to: input.to,
          logicalTemplate: 'INTERVIEW_CANCELLED',
          bodyParams: cancellationTemplateParams(input),
          candidateId: input.candidateId,
          interviewId: input.interviewId,
          messageType,
        }),
    );
  }

  /** Employer invited a candidate to apply for a job. Template first, text only as the guarded fallback. */
  async sendJobInvite(input: {
    to: string;
    candidateName: string;
    companyName: string | null | undefined;
    jobTitle: string;
    candidateId?: string;
  }) {
    const messageType = 'job_invite';
    return this.sendWithTemplateFallback(
      input.to,
      () =>
        this.sendText({
          to: input.to,
          body: buildJobInviteText(input),
          candidateId: input.candidateId,
          messageType,
        }),
      () =>
        this.sendTemplate({
          to: input.to,
          logicalTemplate: 'JOB_INVITE',
          bodyParams: jobInviteTemplateParams(input),
          candidateId: input.candidateId,
          messageType,
        }),
    );
  }

  async sendFeedbackRequest(input: {
    to: string;
    candidateName: string;
    companyName: string | null | undefined;
    jobTitle: string;
    feedbackUrl: string;
    candidateId?: string;
    interviewId?: string;
  }) {
    const messageType = 'interview_feedback_request';
    return this.sendWithTemplateFallback(
      input.to,
      () =>
        this.sendText({
          to: input.to,
          body: `Hi ${input.candidateName}, ${invitationCompanyName(input.companyName)} would like your feedback on the ${input.jobTitle} interview.\n\nShare feedback: ${input.feedbackUrl}`,
          candidateId: input.candidateId,
          interviewId: input.interviewId,
          messageType,
        }),
      () =>
        this.sendTemplate({
          to: input.to,
          logicalTemplate: 'INTERVIEW_FEEDBACK_AVAILABLE',
          bodyParams: feedbackTemplateParams(input),
          candidateId: input.candidateId,
          interviewId: input.interviewId,
          messageType,
        }),
    );
  }

  async sendReminder(input: {
    to: string;
    kind: ReminderKind;
    candidateName: string;
    jobTitle: string;
    scheduledAt: Date;
    interviewId: string;
    candidateId?: string;
    meetingUrl?: string | null;
    timeZone?: string;
  }) {
    const body = buildReminderText(input.kind, input);
    const messageType = `interview_reminder_${input.kind}`;
    return this.sendWithTemplateFallback(
      input.to,
      () =>
        input.kind === '15m' && input.meetingUrl
          ? this.sendInteractiveButtons({
              to: input.to,
              body,
              candidateId: input.candidateId,
              interviewId: input.interviewId,
              messageType,
              buttons: [{ id: startPayload(input.interviewId), title: 'Start Interview' }],
            })
          : this.sendText({
              to: input.to,
              body,
              candidateId: input.candidateId,
              interviewId: input.interviewId,
              messageType,
            }),
      () =>
        this.sendTemplate({
          to: input.to,
          logicalTemplate: REMINDER_LOGICAL_TEMPLATE[input.kind],
          bodyParams: reminderTemplateParams(input.kind, input),
          candidateId: input.candidateId,
          interviewId: input.interviewId,
          messageType,
        }),
    );
  }

  parseInteractivePayload(raw: string | undefined) {
    return parseWaInteractivePayload(raw);
  }

  /**
   * Applies a Meta delivery webhook to the stored OUTBOUND message.
   *
   * - Transitions only move forward (see whatsapp-delivery.util.ts), so duplicate, late or
   *   out-of-order callbacks cannot regress a message.
   * - The write is ONE conditional statement (`status` must still be lower than the new one), so two
   *   callbacks racing each other cannot overwrite a higher status with a lower one.
   * - Unknown message ids are ignored: nothing is created and no row is touched.
   */
  async applyDeliveryStatus(whatsappMessageId: string, status: string, timestamp?: string) {
    const next = storedStatusFromMeta(status);
    if (!next) return { matched: false, applied: false, reason: 'unsupported_status' as const };
    const parsed = timestamp ? Number(timestamp) * 1000 : NaN;
    const at = Number.isFinite(parsed) && parsed > 0 ? new Date(parsed) : new Date();

    const row = await this.prisma.whatsAppMessage.findFirst({
      where: { whatsappMessageId, direction: 'OUTBOUND' },
      select: { id: true, status: true, deliveredAt: true },
    });
    if (!row) return { matched: false, applied: false, reason: 'unknown_message' as const };
    if (!canTransition(String(row.status), next)) {
      return { matched: true, applied: false, reason: 'stale_or_duplicate' as const, status: String(row.status) };
    }

    const data: Record<string, unknown> = { status: next };
    if (next === 'SENT') data.sentAt = at;
    if (next === 'DELIVERED') data.deliveredAt = at;
    if (next === 'READ') {
      data.readAt = at;
      // A read receipt implies it was delivered, even if that callback was lost or arrives later.
      if (!row.deliveredAt) data.deliveredAt = at;
    }
    const updated = await this.prisma.whatsAppMessage.updateMany({
      where: { id: row.id, status: { in: statusesBelow(next) as StoredDeliveryStatus[] } },
      data,
    });
    return updated.count === 1
      ? { matched: true, applied: true, reason: 'applied' as const, status: next }
      : { matched: true, applied: false, reason: 'stale_or_duplicate' as const };
  }

  /** Back-compatible wrapper: returns the updated row, or null when nothing was applied. */
  async markDeliveryStatus(whatsappMessageId: string, status: string, timestamp?: string) {
    const result = await this.applyDeliveryStatus(whatsappMessageId, status, timestamp);
    if (!result.applied) return null;
    return this.prisma.whatsAppMessage.findFirst({ where: { whatsappMessageId } });
  }

  /**
   * Claims the idempotency key by INSERTing the message row. The unique index makes this atomic across
   * every process and instance: exactly one concurrent caller gets the row, the others get `result`.
   * Any database failure fails CLOSED — nothing is sent when duplicate protection cannot be established.
   */
  private async claimOutbound(input: {
    to: string;
    candidateId?: string;
    interviewFk: string | null;
    messageType: string;
    templateName: string | null;
    payloadJson: string;
    idempotencyKey: string;
    fromPhone: string | null;
  }): Promise<
    | { record: { id: string } }
    | {
        result: {
          ok: boolean;
          messageId: string | null;
          recordId: string | null;
          error?: unknown;
          outcome: SendOutcome;
        };
      }
  > {
    const unavailable = (stage: string, err: unknown) => {
      // Class and Prisma code only: Prisma error messages can embed the query parameters.
      const code = (err as { code?: unknown })?.code;
      this.logger.error(
        `WhatsApp ${input.messageType} NOT sent: duplicate protection unavailable (${stage}; ${
          err instanceof Error ? err.constructor.name : 'error'
        }${typeof code === 'string' ? ` ${code}` : ''})`,
      );
      this.events.push({
        kind: 'ERROR',
        summary: `Not sent (duplicate protection unavailable): ${input.messageType}`,
        detail: { stage },
      });
      return {
        result: {
          ok: false,
          messageId: null,
          recordId: null,
          error: {
            error: {
              code: 'IDEMPOTENCY_UNAVAILABLE',
              message: 'Duplicate protection could not be established; the message was not sent.',
            },
          },
          outcome: 'unavailable' as SendOutcome,
        },
      };
    };

    for (let attempt = 1; attempt <= MAX_CLAIM_ATTEMPTS; attempt += 1) {
      try {
        const record = await this.prisma.whatsAppMessage.create({
          data: {
            candidateId: input.candidateId || null,
            interviewId: input.interviewFk,
            toPhone: input.to,
            fromPhone: input.fromPhone,
            messageType: input.messageType,
            templateName: input.templateName,
            direction: 'OUTBOUND',
            status: 'QUEUED',
            payloadJson: input.payloadJson,
            idempotencyKey: input.idempotencyKey,
          },
        });
        return { record };
      } catch (err) {
        if (!isUniqueViolation(err)) return unavailable('claim', err);
      }

      // Someone already holds this key. Decide from the stored row — never from a stale read.
      let existing: ExistingClaim | null;
      try {
        existing = (await this.prisma.whatsAppMessage.findUnique({
          where: { idempotencyKey: input.idempotencyKey },
          select: { id: true, status: true, createdAt: true, whatsappMessageId: true },
        })) as ExistingClaim | null;
      } catch (err) {
        return unavailable('lookup', err);
      }
      if (!existing) continue; // released between the conflict and the read — claim again

      const verdict = judgeExistingClaim(existing);
      if (verdict === 'retire') {
        try {
          // Compare-and-set: only one concurrent caller can retire the expired claim.
          await this.prisma.whatsAppMessage.updateMany({
            where: { id: existing.id, idempotencyKey: input.idempotencyKey },
            data: { idempotencyKey: null },
          });
        } catch (err) {
          return unavailable('retire', err);
        }
        continue;
      }

      this.logger.warn(
        `WhatsApp ${input.messageType} suppressed: identical message already ${existing.status} (record ${existing.id})`,
      );
      this.events.push({
        kind: 'INFO',
        summary: `Suppressed duplicate ${input.messageType} to ${maskPhone(input.to)}`,
        detail: { recordId: existing.id, status: existing.status },
      });
      return {
        result: {
          // Only a message Meta confirmed counts as handed to Meta; an in-flight/unconfirmed one does not.
          ok: verdict === 'confirmed_duplicate',
          messageId: existing.whatsappMessageId ?? null,
          recordId: existing.id,
          outcome: 'duplicate' as SendOutcome,
        },
      };
    }
    return unavailable('contention', new Error('claim contention'));
  }

  private async sendAndPersist(input: {
    to: string;
    candidateId?: string;
    interviewId?: string;
    messageType: string;
    templateName: string | null;
    payload: Record<string, unknown>;
  }) {
    // Test harness may pass synthetic ids (e.g. test_…) that are not EmployerInterview rows.
    const interviewFk =
      input.interviewId &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        input.interviewId,
      )
        ? input.interviewId
        : null;

    const businessPhone = this.config.get<string>('WHATSAPP_DISPLAY_PHONE') || null;
    if (isOwnBusinessNumber(input.to, businessPhone)) {
      const error = {
        error: {
          code: 'RECIPIENT_IS_BUSINESS_NUMBER',
          message: 'Recipient is the WhatsApp Business sender number; Meta rejects this with (#100) Invalid parameter.',
        },
      };
      const rejected = await this.prisma.whatsAppMessage.create({
        data: {
          candidateId: input.candidateId || null,
          interviewId: interviewFk,
          toPhone: input.to,
          fromPhone: businessPhone,
          messageType: input.messageType,
          templateName: input.templateName,
          direction: 'OUTBOUND',
          status: 'FAILED',
          payloadJson: payloadForStorage(input.payload),
          errorJson: JSON.stringify(error),
        },
      });
      this.logger.warn(`WhatsApp ${input.messageType} not sent: recipient is the business sender number`);
      this.events.push({ kind: 'MESSAGE_FAILED', summary: `Refused ${input.messageType}: recipient is the business number`, detail: error });
      return {
        ok: false as const,
        messageId: null,
        recordId: rejected.id as string | null,
        error,
        outcome: 'rejected' as SendOutcome,
      };
    }

    const payloadJson = payloadForStorage(input.payload);

    // Idempotency: a retried task, a double click or a lost response must not message the candidate twice.
    // Interview messages and job invites are de-duplicated; ad-hoc admin/test sends are not.
    const idempotencyKey =
      interviewFk || input.messageType === 'job_invite'
        ? idempotencyKeyFor({
            to: input.to,
            messageType: input.messageType,
            interviewId: interviewFk,
            candidateId: input.candidateId ?? null,
            payloadJson,
          })
        : null;

    let record: { id: string };
    if (idempotencyKey) {
      const claim = await this.claimOutbound({
        to: input.to,
        candidateId: input.candidateId,
        interviewFk,
        messageType: input.messageType,
        templateName: input.templateName,
        payloadJson,
        idempotencyKey,
        fromPhone: businessPhone,
      });
      if ('result' in claim) return claim.result as typeof claim.result & { ok: boolean };
      record = claim.record;
    } else {
      record = await this.prisma.whatsAppMessage.create({
        data: {
          candidateId: input.candidateId || null,
          interviewId: interviewFk,
          toPhone: input.to,
          fromPhone: businessPhone,
          messageType: input.messageType,
          templateName: input.templateName,
          direction: 'OUTBOUND',
          status: 'QUEUED',
          payloadJson,
        },
      });
    }

    // From here on the claim is held. `graphRequest` never throws, but if anything unexpected does,
    // the outcome is unknown — treat it exactly like a timeout (claim kept, nothing else sent).
    let result: Awaited<ReturnType<WhatsAppService['graphPost']>>;
    try {
      result = await this.graphPost(
        `/${this.config.get<string>('WHATSAPP_PHONE_NUMBER_ID')}/messages`,
        input.payload,
      );
    } catch (err) {
      result = {
        ok: false,
        ambiguous: true,
        data: { error: { message: err instanceof Error ? err.constructor.name : 'send error' } },
      };
    }

    if (!result.ok) {
      const ambiguous = Boolean((result as { ambiguous?: boolean }).ambiguous);
      try {
        await this.prisma.whatsAppMessage.update({
          where: { id: record.id },
          data: ambiguous
            ? // Meta may have accepted it: leave it QUEUED and KEEP the key (see whatsapp-idempotency.util.ts).
              { errorJson: JSON.stringify({ ambiguous: true, ...result.data }) }
            : // A definite refusal: nothing was sent, so release the key and let a corrected retry through.
              { status: 'FAILED', errorJson: JSON.stringify(result.data), idempotencyKey: null },
        });
      } catch (err) {
        this.logger.error(
          `WhatsApp ${input.messageType} outcome could not be recorded (${err instanceof Error ? err.constructor.name : 'error'}); claim stays held`,
        );
      }
      this.events.push({
        kind: 'MESSAGE_FAILED',
        summary: `${ambiguous ? 'Unconfirmed' : 'Failed'} ${input.messageType} to ${maskPhone(input.to)}`,
        detail: result.data,
      });
      return {
        ok: false as const,
        messageId: null,
        recordId: record.id as string | null,
        error: result.data,
        outcome: (ambiguous ? 'ambiguous' : 'rejected') as SendOutcome,
      };
    }

    const wamid =
      (result.data as { messages?: Array<{ id?: string }> })?.messages?.[0]?.id || null;
    try {
      await this.prisma.whatsAppMessage.update({
        where: { id: record.id },
        data: {
          status: 'SENT',
          whatsappMessageId: wamid,
          sentAt: new Date(),
        },
      });
    } catch (err) {
      // Meta HAS accepted the message. Reporting a failure would invite a retry (a second message),
      // so report acceptance; the row stays QUEUED with its key held, which also blocks any retry.
      this.logger.error(
        `WhatsApp ${input.messageType} accepted by Meta but the record could not be updated (${err instanceof Error ? err.constructor.name : 'error'})`,
      );
    }
    this.events.push({
      kind: 'MESSAGE_SENT',
      summary: `Accepted ${input.messageType} for ${maskPhone(input.to)}`,
      detail: { wamid, recordId: record.id, interviewId: input.interviewId },
    });
    return {
      ok: true as const,
      messageId: wamid,
      recordId: record.id as string | null,
      data: result.data,
      outcome: 'accepted' as SendOutcome,
    };
  }

  private readonly templateUrlCache = new Map<string, { verdict: TemplateUrlVerdict; expiresAt: number }>();

  /**
   * Is the approved template's URL button pointed at this environment's website? Reads the template
   * from Meta (cached 10 min when verified, 1 min otherwise). FAILS CLOSED: a lookup error, a missing
   * business-account id or an unreadable definition all mean "not verified". Set
   * WHATSAPP_VERIFY_TEMPLATE_URLS=false to switch the check off (not recommended in production).
   */
  async verifyTemplateUrlTarget(templateName: string, languageCode?: string): Promise<TemplateUrlVerdict> {
    if (this.config.get<string>('WHATSAPP_VERIFY_TEMPLATE_URLS') === 'false') return { ok: true };
    const language = languageCode || this.config.get<string>('WHATSAPP_TEMPLATE_LANGUAGE', 'en');
    const expectedPrefix = candidateRescheduleUrl(this.config, '');
    const cacheKey = `${templateName}|${language}|${expectedPrefix}`;
    const cached = this.templateUrlCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.verdict;
    const remember = (verdict: TemplateUrlVerdict) => {
      this.templateUrlCache.set(cacheKey, { verdict, expiresAt: Date.now() + (verdict.ok ? 600_000 : 60_000) });
      return verdict;
    };
    const wabaId = this.config.get<string>('WHATSAPP_BUSINESS_ACCOUNT_ID');
    if (!wabaId) return remember({ ok: false, reason: 'verification_not_configured' });
    const result = await this.graphGet(
      `/${wabaId}/message_templates?name=${encodeURIComponent(templateName)}&fields=name,status,language,components&limit=50`,
    );
    if (!result.ok) return remember({ ok: false, reason: 'lookup_failed' });
    return remember(judgeTemplateUrl((result.data as { data?: unknown }).data, { name: templateName, language, expectedPrefix }));
  }

  /** Business sender number as configured (display format), used to refuse messaging ourselves. */
  getDisplayPhone() {
    return this.config.get<string>('WHATSAPP_DISPLAY_PHONE') || null;
  }

  /**
   * Campaign sender / template sync entry point. Unlike graphRequest it keeps the HTTP status, applies a hard
   * timeout and tells apart "the request never left" from "the outcome is unknown", which the bulk sender needs to
   * avoid duplicate messages. Credentials stay on the server; nothing here is returned to API clients.
   */
  async graphCall(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    timeoutMs = 20_000,
  ): Promise<{
    httpStatus: number;
    body: unknown;
    retryAfterSeconds?: number | null;
    networkError?: { message: string; phase: 'before_send' | 'unknown' };
  }> {
    const token = this.config.get<string>('WHATSAPP_ACCESS_TOKEN', '');
    const version = this.config.get<string>('WHATSAPP_API_VERSION', 'v21.0');
    if (!token) {
      return { httpStatus: 0, body: null, networkError: { message: 'WHATSAPP_ACCESS_TOKEN is not configured', phase: 'before_send' } };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`https://graph.facebook.com/${version}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const parsed = await response.json().catch(() => null);
      const retryAfter = Number(response.headers.get('retry-after'));
      return {
        httpStatus: response.status,
        body: parsed,
        retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
      };
    } catch (err) {
      const cause = (err as { cause?: { code?: string } })?.cause;
      const code = cause?.code || (err as { code?: string })?.code || '';
      const beforeSend = [
        'ENOTFOUND',
        'EAI_AGAIN',
        'ECONNREFUSED',
        'ERR_INVALID_URL',
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        'CERT_HAS_EXPIRED',
        'DEPTH_ZERO_SELF_SIGNED_CERT',
      ].includes(code);
      const message = err instanceof Error ? `${err.name}: ${err.message}${code ? ` (${code})` : ''}` : 'Network error';
      this.logger.warn(`WhatsApp Graph ${method} ${path.split('?')[0]} transport error: ${message}`);
      return { httpStatus: 0, body: null, networkError: { message, phase: beforeSend ? 'before_send' : 'unknown' } };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Message templates on the WhatsApp Business Account (needs WHATSAPP_BUSINESS_ACCOUNT_ID). */
  async fetchMessageTemplates(name?: string) {
    const wabaId = this.config.get<string>('WHATSAPP_BUSINESS_ACCOUNT_ID', '').trim();
    if (!wabaId) return { configured: false as const };
    const fields = 'id,name,status,category,language,components,rejected_reason';
    const filter = name ? `&name=${encodeURIComponent(name)}` : '';
    const result = await this.graphCall('GET', `/${wabaId}/message_templates?fields=${fields}&limit=100${filter}`);
    if (result.networkError || result.httpStatus < 200 || result.httpStatus >= 300) {
      const meta = (result.body as { error?: { message?: string } } | null)?.error?.message;
      return {
        configured: true as const,
        ok: false as const,
        message: meta || result.networkError?.message || `Meta API returned HTTP ${result.httpStatus}`,
      };
    }
    const data = ((result.body as { data?: Array<Record<string, unknown>> } | null)?.data ?? []) as Array<Record<string, unknown>>;
    return { configured: true as const, ok: true as const, templates: data };
  }

  private async graphGet(path: string) {
    return this.graphRequest('GET', path);
  }

  private async graphPost(path: string, body: Record<string, unknown>) {
    return this.graphRequest('POST', path, body);
  }

  /**
   * `ambiguous` = we do not know whether Meta processed the request (timeout, network drop, 5xx):
   * the message may have been accepted even though we never saw the response. Callers must not
   * resend it on another path.
   */
  private async graphRequest(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ ok: boolean; data: Record<string, unknown>; status?: number; ambiguous?: boolean }> {
    const token = this.config.get<string>('WHATSAPP_ACCESS_TOKEN', '');
    const version = this.config.get<string>('WHATSAPP_API_VERSION', 'v21.0');
    if (!token) {
      return { ok: false, data: { error: { message: 'WHATSAPP_ACCESS_TOKEN missing' } } };
    }
    const url = `https://graph.facebook.com/${version}${path}`;
    try {
      const response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
      });
      const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok) {
        this.logger.error(`WhatsApp Graph ${method} ${path} failed: ${JSON.stringify(data)}`);
        return { ok: false, data, status: response.status, ambiguous: response.status >= 500 };
      }
      return { ok: true, data, status: response.status };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Network error';
      this.logger.error(`WhatsApp Graph request error: ${message}`);
      // The request may have reached Meta before the connection dropped / timed out.
      return { ok: false, data: { error: { message } }, ambiguous: true };
    }
  }
}

export type { WhatsAppWebhookBody };
