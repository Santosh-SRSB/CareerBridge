import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Logger,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { assertTaskSecret, isTaskSecretRequired } from '../common/tasks/assert-task-secret';
import { WhatsAppService } from './whatsapp.service';
import { WhatsAppWebhookService } from './whatsapp.webhook.service';
import { InterviewWhatsAppService } from './interview-whatsapp.service';
import { CampaignWorkerService } from './campaigns/campaign-worker.service';
import { CAMPAIGN_TASK_TYPES } from './campaigns/campaign.constants';
import type { ReminderKind } from './whatsapp.types';

function isReminderKind(kind: string | undefined): kind is ReminderKind {
  return kind === '24h' || kind === '2h' || kind === '15m';
}

/** How often Cloud Tasks may re-run a task whose send answered `unavailable`. Override: WHATSAPP_TASK_MAX_UNAVAILABLE_RETRIES (align with the queue's max attempts − 1). */
export const TASK_MAX_UNAVAILABLE_RETRIES = 3;

/**
 * True while another Cloud Tasks attempt will follow a 503. Needs the `X-CloudTasks-TaskRetryCount`
 * header (0 on the first attempt): without it nobody retries, so the failure must be recorded now.
 */
export function taskRetryPending(retryCountHeader: string | undefined, env: NodeJS.ProcessEnv = process.env) {
  if (retryCountHeader === undefined || !/^\d+$/.test(retryCountHeader.trim())) return false;
  const configured = Number.parseInt(env.WHATSAPP_TASK_MAX_UNAVAILABLE_RETRIES ?? '', 10);
  const max = Number.isFinite(configured) && configured >= 0 ? configured : TASK_MAX_UNAVAILABLE_RETRIES;
  return Number.parseInt(retryCountHeader.trim(), 10) < max;
}

/** The send outcome of a task result (invitation: `outcome`; reminder: `sent.outcome`). */
function sendOutcome(result: unknown): string | undefined {
  const value = result as { outcome?: string; sent?: { outcome?: string } } | null;
  return value?.outcome ?? value?.sent?.outcome;
}

@ApiTags('whatsapp')
@SkipThrottle()
@Controller()
export class WhatsAppController {
  private readonly logger = new Logger(WhatsAppController.name);

  constructor(
    private readonly whatsapp: WhatsAppService,
    private readonly webhook: WhatsAppWebhookService,
    private readonly interviewNotify: InterviewWhatsAppService,
    private readonly campaignWorker: CampaignWorkerService,
  ) {}

  /**
   * Meta webhook verification.
   * Callback URL (either works):
   *   https://<host>/api/v1/whatsapp/webhook
   *   https://<host>/api/v1/webhooks/whatsapp
   */
  @Public()
  @Get(['whatsapp/webhook', 'webhooks/whatsapp'])
  verify(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') verifyToken: string,
    @Query('hub.challenge') challenge: string,
    @Res() res: Response,
  ) {
    const verified = this.whatsapp.verifyWebhook(mode, verifyToken, challenge);
    if (!verified) throw new ForbiddenException('Webhook verification failed.');
    return res.status(200).contentType('text/plain').send(String(verified));
  }

  /** Incoming WhatsApp messages and delivery status updates. */
  @Public()
  @Post(['whatsapp/webhook', 'webhooks/whatsapp'])
  @HttpCode(200)
  @UsePipes(new ValidationPipe({ whitelist: false, forbidNonWhitelisted: false, transform: false }))
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-hub-signature-256') signature: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    const raw = req.rawBody;
    if (!this.whatsapp.validateSignature(raw, signature)) {
      throw new ForbiddenException('Invalid WhatsApp webhook signature.');
    }
    await this.webhook.handleWebhook(body);
    return { status: 'received' };
  }

  /**
   * Cloud Tasks worker entry (optional). Protected by shared secret.
   *
   * Answers 200 for every outcome EXCEPT `unavailable` (duplicate protection could not be established:
   * nothing was sent), which answers 503 so Cloud Tasks retries — at most TASK_MAX_UNAVAILABLE_RETRIES
   * times, counted from the `X-CloudTasks-TaskRetryCount` header. `ambiguous` (Meta may have accepted
   * the message) is NEVER retried: the 24 h hold stays and the answer is 200. Calls without that header
   * (manual / non-Cloud-Tasks) are never retried either.
   */
  @Public()
  @Post('whatsapp/tasks/run')
  @HttpCode(200)
  async runTask(
    @Headers('x-whatsapp-task-secret') secret: string | undefined,
    @Body() body: { type?: string; interviewId?: string; kind?: string; campaignId?: string },
    @Headers('x-cloudtasks-taskretrycount') retryCountHeader?: string,
  ) {
    assertTaskSecret(process.env.WHATSAPP_TASK_SECRET, secret, {
      requireConfigured: isTaskSecretRequired(),
      invalidMessage: 'Invalid task secret.',
    });
    const retryPending = taskRetryPending(retryCountHeader);
    if (body.type === 'interview_invitation' && body.interviewId) {
      const result = await this.interviewNotify.sendInvitationNow(
        body.interviewId,
        body.kind === 'reschedule' ? 'reschedule' : 'initial',
        { retryPending },
      );
      return this.retryOnlyIfUnavailable(result, retryPending, body.type);
    }
    if (body.type === 'interview_reminder' && body.interviewId && isReminderKind(body.kind)) {
      const result = await this.webhook.sendReminderNow(body.interviewId, body.kind);
      return this.retryOnlyIfUnavailable(result, retryPending, body.type);
    }
    // Bulk campaign dispatch is safe to repeat: the campaign lease and recipient claim are atomic.
    // Non-2xx would make Cloud Tasks retry; dispatch reports problems in its result instead.
    if (body.type === CAMPAIGN_TASK_TYPES.dispatch && body.campaignId) {
      return this.campaignWorker.dispatch(body.campaignId);
    }
    if (body.type === CAMPAIGN_TASK_TYPES.recover) {
      return this.campaignWorker.recoverAll();
    }
    return { ok: false, reason: 'unknown_task' };
  }

  private retryOnlyIfUnavailable<T>(result: T, retryPending: boolean, type: string): T {
    if (retryPending && sendOutcome(result) === 'unavailable') {
      this.logger.warn(`WhatsApp task ${type} not sent (duplicate protection unavailable); asking Cloud Tasks to retry`);
      throw new ServiceUnavailableException('Temporarily unavailable; retry.');
    }
    return result;
  }
}
