import { Body, Controller, ForbiddenException, Get, Logger, NotFoundException, Post, Query, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { UserType } from '../prisma/client';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsAppService, maskPhone } from './whatsapp.service';
import { WhatsAppWebhookService } from './whatsapp.webhook.service';
import { parseInteractivePayload, simulatedButtonPayload } from './whatsapp.templates';
import { InterviewWhatsAppService } from './interview-whatsapp.service';
import type { ReminderKind } from './whatsapp.types';

/** A phone number as typed by an operator: optional +, digits, spaces, dashes, brackets. */
const PHONE_PATTERN = /^\+?[0-9][0-9\s()-]{6,18}[0-9]$/;

export class SendTestDto {
  @IsString()
  @MinLength(8)
  @MaxLength(24)
  @Matches(PHONE_PATTERN, { message: 'to must be a phone number' })
  to!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  body?: string;
}

export class SendInviteDto {
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  candidateName!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(24)
  @Matches(PHONE_PATTERN, { message: 'to must be a phone number' })
  to!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(150)
  jobTitle!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  companyName?: string;

  @IsString()
  @MaxLength(32)
  interviewDate!: string;

  @IsString()
  @MaxLength(16)
  interviewTime!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  interviewId?: string;

  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(480)
  durationMin?: number;
}

export class SimulateWebhookDto {
  @IsIn(['CONFIRM', 'RESCHEDULE', 'SLOT', 'DECLINE'])
  action!: 'CONFIRM' | 'RESCHEDULE' | 'SLOT' | 'DECLINE';

  @IsString()
  @MaxLength(64)
  interviewId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  slotIso?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  fromPhone?: string;
}

export class ReminderDto {
  @IsString()
  @MaxLength(64)
  interviewId!: string;

  @IsIn(['24h', '2h', '15m'])
  kind!: ReminderKind;
}

export class ResendInviteDto {
  @IsString()
  @MaxLength(64)
  interviewId!: string;
}

/** Every endpoint below that can make WhatsApp send something (or change an interview). */
const SEND_LIMIT = { default: { limit: 20, ttl: 60_000 } };

type EnvReader = { get<T = string>(key: string): T | undefined };

export function isProductionEnv(config: EnvReader) {
  return String(config.get<string>('NODE_ENV') || '').trim() === 'production';
}

/** simulate-webhook: on outside production; in production only with WHATSAPP_ENABLE_SIMULATE_WEBHOOK=true. */
export function simulateWebhookEnabled(config: EnvReader) {
  return !isProductionEnv(config) || String(config.get<string>('WHATSAPP_ENABLE_SIMULATE_WEBHOOK') || '').trim() === 'true';
}

@ApiTags('admin-whatsapp')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles(UserType.SUPER_ADMIN, UserType.PLATFORM_ADMIN, UserType.PLATFORM_OPERATOR)
@Controller('admin/integrations/whatsapp')
export class WhatsAppAdminController {
  private readonly logger = new Logger(WhatsAppAdminController.name);

  constructor(
    private readonly whatsapp: WhatsAppService,
    private readonly webhook: WhatsAppWebhookService,
    private readonly interviewNotify: InterviewWhatsAppService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Optional guard rail for the ad-hoc test endpoints: when WHATSAPP_TEST_ALLOWED_RECIPIENTS is set
   * (comma-separated numbers) only those recipients may be messaged. Unset = unchanged behaviour.
   */
  assertRecipientAllowed(to: string) {
    const raw = (this.config.get<string>('WHATSAPP_TEST_ALLOWED_RECIPIENTS') || '').trim();
    if (!raw) return;
    const normalise = (value: string) => {
      const digits = value.replace(/\D/g, '');
      return digits.length === 10 ? `91${digits}` : digits;
    };
    const allowed = raw.split(',').map(normalise).filter(Boolean);
    if (!allowed.includes(normalise(to))) {
      throw new ForbiddenException('Recipient is not on the WhatsApp test allow-list.');
    }
  }

  /**
   * Same guard rail for the routes that message the candidate of an existing interview (resend-invite,
   * reminder, simulate-webhook): the recipient is resolved exactly as the services resolve it
   * (`resolveNotifyPhone`: opt-in and number precedence included), so the check applies to the number
   * that would really be messaged. Unset allow-list = no lookup, behaviour unchanged. An interview that
   * does not exist, or has no consented number, receives nothing and is left to the service to answer.
   */
  async assertInterviewRecipientAllowed(interviewId: string) {
    if (!(this.config.get<string>('WHATSAPP_TEST_ALLOWED_RECIPIENTS') || '').trim()) return;
    const interview = await this.prisma.employerInterview.findUnique({
      where: { id: interviewId },
      select: {
        application: { select: { candidate: { select: { whatsappOptIn: true, whatsappNumber: true } } } },
      },
    });
    const phone = interview ? this.webhook.resolveNotifyPhone(interview.application.candidate) : null;
    if (phone) this.assertRecipientAllowed(phone);
  }

  /**
   * simulate-webhook builds an "ACTION:<id>" payload that the real button handler re-parses (trim, split
   * at the first ":", keyword fallback, lookup by phone when no id). The allow-list must therefore be
   * checked against the interview THAT parse yields, not against the id as typed. An action that would
   * have to find its interview by phone is refused while the allow-list is active.
   */
  async assertSimulateRecipientAllowed(dto: { action: string; interviewId: string; slotIso?: string }) {
    if (!(this.config.get<string>('WHATSAPP_TEST_ALLOWED_RECIPIENTS') || '').trim()) return;
    const parsed = parseInteractivePayload(simulatedButtonPayload(dto));
    if (parsed.action === 'UNKNOWN') return; // the handler does nothing
    if (!parsed.interviewId) {
      throw new ForbiddenException('simulate-webhook needs an explicit interview id while the recipient allow-list is active.');
    }
    await this.assertInterviewRecipientAllowed(parsed.interviewId);
  }

  /**
   * simulate-webhook acts as the candidate (confirm / reschedule / decline any interview, with the
   * ownership check skipped) and can message real candidates, so it is OFF in production unless
   * WHATSAPP_ENABLE_SIMULATE_WEBHOOK=true; once enabled there it is SUPER_ADMIN only. Outside
   * production it stays available to the controller's normal admin roles.
   */
  assertSimulateAllowed(user: { role?: string } | undefined) {
    if (!simulateWebhookEnabled(this.config)) throw new NotFoundException();
    if (isProductionEnv(this.config) && user?.role !== UserType.SUPER_ADMIN) {
      throw new ForbiddenException('simulate-webhook requires a super admin in production.');
    }
  }

  /** Who did what. Never stores message bodies, tokens or full phone numbers. Best effort: a logging failure must not hide the action. */
  async audit(
    user: { id?: string } | undefined,
    action: string,
    resourceId: string | null,
    detail: Record<string, unknown>,
  ) {
    try {
      await this.prisma.auditLog.create({
        data: {
          userId: user?.id || null,
          action,
          resourceType: 'WHATSAPP',
          resourceId,
          newValue: JSON.stringify(detail),
        },
      });
    } catch (err) {
      this.logger.error(`Audit write failed for ${action} (${err instanceof Error ? err.constructor.name : 'error'})`);
    }
  }

  @Get('status')
  status() {
    return {
      connection: this.whatsapp.getConnectionStatus(),
      events: this.whatsapp.events.list(40),
    };
  }

  @Get('events')
  events(@Query('limit') limit?: string) {
    return { items: this.whatsapp.events.list(Number(limit) || 50) };
  }

  @Post('events/clear')
  clearEvents() {
    this.whatsapp.events.clear();
    return { ok: true };
  }

  @Post('test/connection')
  testConnection() {
    return this.whatsapp.testConnection();
  }

  @Post('test/send')
  @Throttle(SEND_LIMIT)
  async sendTest(@Body() dto: SendTestDto, @CurrentUser() user?: { id: string }) {
    this.assertRecipientAllowed(dto.to);
    const sent = await this.whatsapp.sendText({
      to: dto.to,
      body: dto.body || 'This is a test message from the CareerBridge Resume & Jobs platform.',
      messageType: 'test_text',
    });
    await this.audit(user, 'WHATSAPP_TEST_SEND', null, {
      to: maskPhone(dto.to),
      messageType: 'test_text',
      outcome: (sent as { outcome?: string }).outcome ?? null,
      ok: sent.ok,
    });
    return sent;
  }

  @Post('test/invitation')
  @Throttle(SEND_LIMIT)
  async sendInvitation(@Body() dto: SendInviteDto, @CurrentUser() user?: { id: string }) {
    this.assertRecipientAllowed(dto.to);
    const scheduledAt = parseDateTime(dto.interviewDate, dto.interviewTime);
    const interviewId = dto.interviewId || `test_${Date.now()}`;

    // Optional: create a lightweight test interview row if a real UUID employer interview is not provided
    let persistedId = interviewId;
    if (!dto.interviewId) {
      this.whatsapp.events.push({
        kind: 'INFO',
        summary: `Test invitation without DB interview id — using ${interviewId}`,
      });
    } else {
      persistedId = dto.interviewId;
    }

    const sent = await this.whatsapp.sendInterviewInvitation({
      to: dto.to,
      candidateName: dto.candidateName,
      jobTitle: dto.jobTitle,
      companyName: dto.companyName,
      scheduledAt,
      durationMin: dto.durationMin || 20,
      interviewId: persistedId,
    });
    await this.audit(user, 'WHATSAPP_TEST_INVITATION', persistedId, {
      to: maskPhone(dto.to),
      messageType: 'interview_invitation',
      outcome: (sent as { outcome?: string }).outcome ?? null,
      ok: sent.ok,
    });
    return { ...sent, interviewId: persistedId, scheduledAt: scheduledAt.toISOString() };
  }

  @Post('test/simulate-webhook')
  @Throttle(SEND_LIMIT)
  async simulate(@Body() dto: SimulateWebhookDto, @CurrentUser() user?: { id: string; role?: string }) {
    this.assertSimulateAllowed(user);
    await this.assertSimulateRecipientAllowed(dto);
    const result = await this.webhook.simulateButton(dto);
    await this.audit(user, 'WHATSAPP_SIMULATE_WEBHOOK', dto.interviewId, { action: dto.action });
    return result;
  }

  @Post('test/reminder')
  @Throttle(SEND_LIMIT)
  async reminder(@Body() dto: ReminderDto, @CurrentUser() user?: { id: string }) {
    await this.assertInterviewRecipientAllowed(dto.interviewId);
    const result = await this.webhook.sendReminderNow(dto.interviewId, dto.kind);
    await this.audit(user, 'WHATSAPP_TEST_REMINDER', dto.interviewId, { kind: dto.kind });
    return result;
  }

  @Post('test/resend-invite')
  @Throttle(SEND_LIMIT)
  async resend(@Body() body: ResendInviteDto, @CurrentUser() user?: { id: string }) {
    await this.assertInterviewRecipientAllowed(body.interviewId);
    const result = await this.interviewNotify.sendInvitationNow(body.interviewId);
    await this.audit(user, 'WHATSAPP_RESEND_INVITE', body.interviewId, {});
    return result;
  }

  @Get('messages')
  async messages(@Query('limit') limit?: string) {
    const take = Math.min(Number(limit) || 30, 100);
    const rows = await this.prisma.whatsAppMessage.findMany({
      orderBy: { createdAt: 'desc' },
      take,
    });
    return { items: rows };
  }
}

function parseDateTime(dateRaw: string, timeRaw: string) {
  // Accept "2026-08-25" + "11:00" / "11:00 AM"
  const datePart = dateRaw.trim();
  let hours = 11;
  let minutes = 0;
  const ampm = timeRaw.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (ampm) {
    hours = Number(ampm[1]);
    minutes = Number(ampm[2]);
    const mer = ampm[3]?.toUpperCase();
    if (mer === 'PM' && hours < 12) hours += 12;
    if (mer === 'AM' && hours === 12) hours = 0;
  }
  const iso = `${datePart}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00+05:30`;
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) {
    return new Date(Date.now() + 24 * 60 * 60 * 1000);
  }
  return value;
}
