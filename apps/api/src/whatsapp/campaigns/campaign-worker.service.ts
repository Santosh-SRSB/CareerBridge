import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../../prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CloudTasksService } from '../../common/tasks/cloud-tasks.service';
import { WhatsAppService } from '../whatsapp.service';
import { CAMPAIGN_SEND_DEFAULTS, CAMPAIGN_TASK_TYPES, VALIDATION_REASONS } from './campaign.constants';
import { CampaignConfigService } from './campaign-config.service';
import { CampaignConsentService } from './campaign-consent.service';
import { CampaignEventsService } from './campaign-events.service';
import { toWaRecipient } from './campaign-phone.util';
import { opaqueDataFor } from './campaign-reconcile.util';
import {
  classifyGraphResult,
  computeBackoffMs,
  createRateLimiter,
  runWithConcurrency,
  sanitizeProviderResponse,
  type GraphResult,
  type SendOutcome,
} from './campaign-send.util';
import { buildTemplateMessagePayload } from './campaign-template.util';

type ClaimedRecipient = {
  id: string;
  phoneE164: string;
  templateParams: unknown;
  attemptCount: number;
  consentBasis: string | null;
};

type LeasedCampaign = {
  id: string;
  templateName: string | null;
  templateLanguage: string | null;
  ratePerSecond: number;
  concurrency: number;
  maxAttempts: number;
  bodyVariableCount: number;
};

export type DispatchResult = {
  ok: boolean;
  skipped?: string;
  processed: number;
  submitted: number;
  paused?: string;
};

/**
 * Raw SQL note: Prisma stores DateTime as TIMESTAMP(3) WITHOUT time zone, in UTC. Comparing those columns with a bare NOW()
 * is wrong when the database session time zone is not UTC, so every raw comparison uses (NOW() AT TIME ZONE 'UTC').
 */
/** Per-recipient codes that are routine for a real contact list and must not trip the circuit breaker. */
const ROUTINE_RECIPIENT_REJECTIONS = new Set(['131026', '131049', '131050', '131047', '131021', '131030']);
const CIRCUIT_BREAKER_THRESHOLD = 25;

/**
 * Background sender. Runs inside the existing WhatsApp Cloud Tasks queue (`/whatsapp/tasks/run`), one
 * self-chaining task per campaign:
 *
 *   dispatch -> take the campaign lease -> claim a small group of QUEUED recipients (FOR UPDATE SKIP LOCKED)
 *            -> pace (requests/second) with bounded concurrency -> persist every outcome
 *            -> release the lease -> enqueue the next dispatch (immediately, or at the earliest retry time)
 *
 * Every recipient is its own row and its own Graph API request, claimed atomically, so two workers can never
 * send the same recipient. A request whose outcome is unknown is parked as UNCERTAIN, never auto-retried.
 */
@Injectable()
export class CampaignWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CampaignWorkerService.name);
  private timer: NodeJS.Timeout | null = null;
  private lastPrune = 0;
  /** Test seam: replaces the Graph call. */
  graphSender?: (payload: Record<string, unknown>) => Promise<GraphResult>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly settings: CampaignConfigService,
    private readonly whatsapp: WhatsAppService,
    private readonly cloudTasks: CloudTasksService,
    private readonly events: CampaignEventsService,
    private readonly consent: CampaignConsentService,
  ) {}

  onModuleInit() {
    const interval = Number(this.config.get('WHATSAPP_CAMPAIGN_RECOVERY_INTERVAL_MS', '120000'));
    if (!Number.isFinite(interval) || interval <= 0 || process.env.NODE_ENV === 'test') return;
    // First pass shortly after boot picks up work interrupted by a deploy/restart.
    setTimeout(() => void this.recoverAll().catch(() => undefined), 20_000).unref();
    this.timer = setInterval(() => void this.recoverAll().catch((err) => this.logger.warn(`Recovery sweep failed: ${err instanceof Error ? err.message : String(err)}`)), interval);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ------------------------------------------------------------------------------------------------ recovery

  /** Re-enqueues campaigns that have due work but no live worker (crash, deploy, lost task). */
  async recoverAll() {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT c.id FROM whatsapp_campaigns c
      WHERE c.status IN ('QUEUED', 'PROCESSING')
        AND (c.worker_lease_until IS NULL OR c.worker_lease_until < (NOW() AT TIME ZONE 'UTC'))
        AND EXISTS (
          SELECT 1 FROM whatsapp_campaign_recipients r
          WHERE r.campaign_id = c.id AND r.validation_status = 'VALID'
            AND (
              (r.submission_status = 'QUEUED' AND (r.next_attempt_at IS NULL OR r.next_attempt_at <= (NOW() AT TIME ZONE 'UTC')))
              OR (r.submission_status = 'PROCESSING' AND r.lease_expires_at < (NOW() AT TIME ZONE 'UTC'))
            )
        )
      LIMIT 25
    `;
    for (const row of rows) await this.enqueue(row.id);
    if (Date.now() - this.lastPrune > 3_600_000) {
      this.lastPrune = Date.now();
      await this.events.pruneOrphans().catch(() => undefined);
    }
    if (rows.length) this.logger.log(JSON.stringify({ msg: 'campaign_recovery', campaigns: rows.length }));
    return { recovered: rows.length };
  }

  private enqueue(campaignId: string, scheduleAt?: Date) {
    return this.cloudTasks.enqueueWhatsAppJob(
      { type: CAMPAIGN_TASK_TYPES.dispatch, campaignId },
      () => this.dispatch(campaignId),
      scheduleAt,
    );
  }

  // ------------------------------------------------------------------------------------------------ dispatch

  private async acquireLease(campaignId: string): Promise<LeasedCampaign | null> {
    const leaseUntil = new Date(Date.now() + CAMPAIGN_SEND_DEFAULTS.workerLeaseMs);
    const rows = await this.prisma.$queryRaw<Array<Omit<LeasedCampaign, 'bodyVariableCount'>>>`
      UPDATE whatsapp_campaigns
      SET worker_lease_until = ${leaseUntil},
          status = 'PROCESSING',
          started_at = COALESCE(started_at, (NOW() AT TIME ZONE 'UTC')),
          updated_at = (NOW() AT TIME ZONE 'UTC')
      WHERE id = ${campaignId}
        AND status IN ('QUEUED', 'PROCESSING')
        AND (worker_lease_until IS NULL OR worker_lease_until < (NOW() AT TIME ZONE 'UTC'))
      RETURNING id, template_name AS "templateName", template_language AS "templateLanguage",
                rate_per_second AS "ratePerSecond", concurrency, max_attempts AS "maxAttempts"
    `;
    const campaign = rows[0];
    if (!campaign) return null;
    const template = await this.prisma.whatsAppCampaign.findUnique({
      where: { id: campaignId },
      select: { template: { select: { bodyVariableCount: true } } },
    });
    return { ...campaign, bodyVariableCount: template?.template?.bodyVariableCount ?? 0 };
  }

  private async renewLease(campaignId: string) {
    const leaseUntil = new Date(Date.now() + CAMPAIGN_SEND_DEFAULTS.workerLeaseMs);
    const result = await this.prisma.whatsAppCampaign.updateMany({
      where: { id: campaignId, status: 'PROCESSING' },
      data: { workerLeaseUntil: leaseUntil },
    });
    return result.count > 0;
  }

  private async releaseLease(campaignId: string) {
    await this.prisma.whatsAppCampaign.updateMany({ where: { id: campaignId }, data: { workerLeaseUntil: null } });
  }

  async pauseCampaign(campaignId: string, reason: string, detail?: string) {
    await this.prisma.whatsAppCampaign.updateMany({
      where: { id: campaignId, status: { in: ['QUEUED', 'PROCESSING'] } },
      data: { status: 'PAUSED', pausedReason: reason.slice(0, 300), lastError: (detail ?? reason).slice(0, 500) },
    });
    this.logger.warn(JSON.stringify({ msg: 'campaign_auto_paused', campaignId, reason }));
  }

  /**
   * Cloud Tasks / local entry point. Safe to invoke repeatedly and concurrently: the lease admits one worker
   * per campaign and every recipient is claimed atomically.
   */
  async dispatch(campaignId: string): Promise<DispatchResult> {
    const result: DispatchResult = { ok: true, processed: 0, submitted: 0 };
    const campaign = await this.acquireLease(campaignId);
    if (!campaign) return { ...result, skipped: 'campaign_not_runnable_or_leased' };

    const startedAt = Date.now();
    const maxRunMs = Number(this.config.get('WHATSAPP_CAMPAIGN_MAX_RUN_MS', String(4 * 60_000)));
    const settings = await this.settings.getSettings();
    const groupSize = Math.max(1, Math.min(settings.batchSize, campaign.concurrency * 4));
    const limiter = createRateLimiter(campaign.ratePerSecond);
    const state = { stop: false, pausedReason: undefined as string | undefined, consecutiveRejections: { code: '', count: 0 } };

    try {
      await this.recoverStale(campaignId);
      const phoneNumberId = this.config.get<string>('WHATSAPP_PHONE_NUMBER_ID', '');
      if (!this.graphSender && (!phoneNumberId || !this.config.get<string>('WHATSAPP_ACCESS_TOKEN'))) {
        await this.pauseCampaign(campaignId, 'WhatsApp Cloud API credentials are not configured on the server.');
        return { ...result, paused: 'not_configured' };
      }

      while (!state.stop && Date.now() - startedAt < maxRunMs) {
        if (!(await this.settings.getSettings()).enabled) {
          await this.pauseCampaign(campaignId, 'Campaigns were disabled by a Super Admin.');
          state.pausedReason = 'disabled';
          break;
        }
        if (!(await this.renewLease(campaignId))) break; // paused / cancelled / lost
        const claimed = await this.claim(campaignId, groupSize);
        if (!claimed.length) break;
        await runWithConcurrency(claimed, campaign.concurrency, async (row) => {
          if (state.stop) {
            await this.release(row.id);
            return;
          }
          await limiter.acquire();
          const outcome = await this.sendOne(campaign, row, phoneNumberId);
          if (!outcome) return;
          result.processed += 1;
          if (outcome.kind === 'ACCEPTED') {
            result.submitted += 1;
            state.consecutiveRejections = { code: '', count: 0 };
          } else if (outcome.kind === 'BLOCKER') {
            state.stop = true;
            state.pausedReason = `Meta: ${outcome.code} ${outcome.message}`;
            await this.pauseCampaign(campaignId, `Paused automatically: ${outcome.message}`.slice(0, 280), `${outcome.code}: ${outcome.message}`);
          } else if (outcome.kind === 'PERMANENT' && !ROUTINE_RECIPIENT_REJECTIONS.has(outcome.code)) {
            const same = state.consecutiveRejections.code === outcome.code;
            state.consecutiveRejections = { code: outcome.code, count: same ? state.consecutiveRejections.count + 1 : 1 };
            if (state.consecutiveRejections.count >= CIRCUIT_BREAKER_THRESHOLD) {
              state.stop = true;
              state.pausedReason = `Repeated Meta rejection ${outcome.code}`;
              await this.pauseCampaign(
                campaignId,
                `Paused automatically after ${CIRCUIT_BREAKER_THRESHOLD} consecutive Meta rejections (${outcome.code}).`,
                `${outcome.code}: ${outcome.message}`,
              );
            }
          }
        });
      }
      if (state.pausedReason) result.paused = state.pausedReason;
    } catch (err) {
      result.ok = false;
      this.logger.error(`Campaign dispatch failed campaignId=${campaignId}: ${err instanceof Error ? err.stack || err.message : String(err)}`);
      await this.prisma.whatsAppCampaign
        .update({ where: { id: campaignId }, data: { lastError: (err instanceof Error ? err.message : String(err)).slice(0, 500) } })
        .catch(() => undefined);
    } finally {
      await this.releaseLease(campaignId).catch(() => undefined);
    }

    await this.afterRun(campaignId).catch((err) => this.logger.error(`afterRun failed campaignId=${campaignId}: ${err instanceof Error ? err.message : String(err)}`));
    return result;
  }

  /** Completion check, then schedule the next pass (now, or when the earliest retry is due). */
  private async afterRun(campaignId: string) {
    const rows = await this.prisma.$queryRaw<Array<{ queued: number; processing: number; nextAt: Date | null }>>`
      SELECT COUNT(*) FILTER (WHERE submission_status = 'QUEUED')::int AS "queued",
             COUNT(*) FILTER (WHERE submission_status = 'PROCESSING')::int AS "processing",
             MIN(next_attempt_at) FILTER (WHERE submission_status = 'QUEUED') AS "nextAt"
      FROM whatsapp_campaign_recipients WHERE campaign_id = ${campaignId} AND validation_status = 'VALID'
    `;
    const { queued, processing, nextAt } = rows[0] ?? { queued: 0, processing: 0, nextAt: null };
    const campaign = await this.prisma.whatsAppCampaign.findUnique({ where: { id: campaignId }, select: { status: true } });
    if (!campaign || !['QUEUED', 'PROCESSING'].includes(campaign.status)) return;

    if (queued === 0 && processing === 0) {
      await this.prisma.whatsAppCampaign.updateMany({
        where: { id: campaignId, status: { in: ['QUEUED', 'PROCESSING'] } },
        data: { status: 'COMPLETED', completedAt: new Date(), pausedReason: null },
      });
      this.logger.log(JSON.stringify({ msg: 'campaign_completed', campaignId }));
      return;
    }
    if (queued > 0) {
      const due = !nextAt || nextAt.getTime() <= Date.now();
      await this.enqueue(campaignId, due ? undefined : nextAt!);
      return;
    }
    // Only in-flight recipients remain (another worker, or a lease that must expire first).
    await this.enqueue(campaignId, new Date(Date.now() + CAMPAIGN_SEND_DEFAULTS.leaseMs + 5_000));
  }

  // ------------------------------------------------------------------------------------------------ claim / recover

  /** Recipients whose worker disappeared: never-started ones are safe to requeue, started ones are UNCERTAIN. */
  async recoverStale(campaignId: string) {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; submissionStatus: string }>>`
      UPDATE whatsapp_campaign_recipients
      SET submission_status = CASE WHEN api_call_started_at IS NULL THEN 'QUEUED' ELSE 'UNCERTAIN' END,
          failure_code = CASE WHEN api_call_started_at IS NULL THEN failure_code ELSE 'OUTCOME_UNKNOWN' END,
          failure_reason = CASE WHEN api_call_started_at IS NULL THEN failure_reason
            ELSE 'The worker stopped while this message was being submitted. It may or may not have been sent; it was not retried automatically.' END,
          lease_expires_at = NULL,
          updated_at = (NOW() AT TIME ZONE 'UTC')
      WHERE campaign_id = ${campaignId} AND submission_status = 'PROCESSING' AND lease_expires_at < (NOW() AT TIME ZONE 'UTC')
      RETURNING id, submission_status AS "submissionStatus"
    `;
    const uncertain = rows.filter((r) => r.submissionStatus === 'UNCERTAIN');
    if (uncertain.length) {
      await this.prisma.whatsAppMessageEvent.createMany({
        data: uncertain.map((r) => ({
          campaignId,
          recipientId: r.id,
          source: 'API',
          eventType: 'api_uncertain',
          errorCode: 'OUTCOME_UNKNOWN',
          errorMessage: 'Worker stopped mid-submission.',
          eventKey: `api:${r.id}:recovery:${Date.now()}`,
        })),
        skipDuplicates: true,
      });
      this.logger.warn(JSON.stringify({ msg: 'campaign_uncertain_recipients', campaignId, count: uncertain.length }));
    }
    return { requeued: rows.length - uncertain.length, uncertain: uncertain.length };
  }

  private async claim(campaignId: string, limit: number): Promise<ClaimedRecipient[]> {
    const leaseUntil = new Date(Date.now() + CAMPAIGN_SEND_DEFAULTS.leaseMs);
    return this.prisma.$queryRaw<ClaimedRecipient[]>`
      WITH picked AS (
        SELECT id FROM whatsapp_campaign_recipients
        WHERE campaign_id = ${campaignId}
          AND validation_status = 'VALID'
          AND submission_status = 'QUEUED'
          AND (next_attempt_at IS NULL OR next_attempt_at <= (NOW() AT TIME ZONE 'UTC'))
        ORDER BY row_number
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE whatsapp_campaign_recipients r
      SET submission_status = 'PROCESSING', lease_expires_at = ${leaseUntil}, api_call_started_at = NULL, updated_at = (NOW() AT TIME ZONE 'UTC')
      FROM picked WHERE r.id = picked.id
      RETURNING r.id, r.phone_e164 AS "phoneE164", r.template_params AS "templateParams",
                r.attempt_count AS "attemptCount", r.consent_basis AS "consentBasis"
    `;
  }

  private async release(recipientId: string) {
    await this.prisma.whatsAppCampaignRecipient.updateMany({
      where: { id: recipientId, submissionStatus: 'PROCESSING', apiCallStartedAt: null },
      data: { submissionStatus: 'QUEUED', leaseExpiresAt: null },
    });
  }

  // ------------------------------------------------------------------------------------------------ one recipient

  private async sendOne(campaign: LeasedCampaign, row: ClaimedRecipient, phoneNumberId: string): Promise<SendOutcome | null> {
    const params = Array.isArray(row.templateParams) ? (row.templateParams as string[]) : [];
    if (!campaign.templateName || !campaign.templateLanguage) {
      await this.markFailed(row.id, 'TEMPLATE_MISSING', 'The campaign has no template configured.', campaign.id, row.attemptCount);
      return { kind: 'PERMANENT', code: 'TEMPLATE_MISSING', message: 'No template', raw: null };
    }
    if (params.length !== campaign.bodyVariableCount) {
      // Caught before Meta: a parameter-count mismatch can never succeed.
      await this.markFailed(
        row.id,
        'PARAM_MISMATCH',
        `Template expects ${campaign.bodyVariableCount} variable(s) but ${params.length} were resolved.`,
        campaign.id,
        row.attemptCount,
      );
      return { kind: 'PERMANENT', code: 'PARAM_MISMATCH', message: 'Parameter mismatch', raw: null };
    }

    // Cancel/pause can land after claim; never call Meta once the campaign is no longer runnable.
    const live = await this.prisma.whatsAppCampaign.findUnique({ where: { id: campaign.id }, select: { status: true } });
    if (!live || !['QUEUED', 'PROCESSING'].includes(live.status)) {
      await this.prisma.whatsAppCampaignRecipient.updateMany({
        where: { id: row.id, submissionStatus: 'PROCESSING', apiCallStartedAt: null },
        data: {
          submissionStatus: live?.status === 'CANCELLED' ? 'SKIPPED' : 'QUEUED',
          failureCode: live?.status === 'CANCELLED' ? 'CANCELLED' : null,
          failureReason: live?.status === 'CANCELLED' ? 'Campaign cancelled before this message was sent.' : null,
          leaseExpiresAt: null,
          nextAttemptAt: null,
        },
      });
      return null;
    }

    // Re-check opt-out / live platform consent after confirm so a later STOP or opt-out clears the send.
    if (await this.consent.isBlockedAtSendTime(row.phoneE164, row.consentBasis)) {
      await this.prisma.whatsAppCampaignRecipient.updateMany({
        where: { id: row.id, submissionStatus: 'PROCESSING' },
        data: {
          validationStatus: 'SUPPRESSED',
          validationReason: VALIDATION_REASONS.OPTED_OUT,
          validationDetail: 'Consent was withdrawn after the campaign was confirmed; message was not sent.',
          submissionStatus: 'SKIPPED',
          failureCode: VALIDATION_REASONS.OPTED_OUT,
          failureReason: 'Number is opted out or no longer has platform WhatsApp consent.',
          leaseExpiresAt: null,
          nextAttemptAt: null,
        },
      });
      return null;
    }

    // From here the request may reach Meta. Persist that fact first so a crash is recognised as UNCERTAIN.
    const started = await this.prisma.$queryRaw<Array<{ attemptCount: number }>>`
      UPDATE whatsapp_campaign_recipients
      SET api_call_started_at = (NOW() AT TIME ZONE 'UTC'), attempt_count = attempt_count + 1, updated_at = (NOW() AT TIME ZONE 'UTC')
      WHERE id = ${row.id} AND submission_status = 'PROCESSING'
      RETURNING attempt_count AS "attemptCount"
    `;
    if (!started[0]) return null; // taken over by recovery or cancelled meanwhile
    const attempt = started[0].attemptCount;

    const payload = buildTemplateMessagePayload({
      to: toWaRecipient(row.phoneE164),
      templateName: campaign.templateName,
      language: campaign.templateLanguage,
      params,
      opaqueData: opaqueDataFor(row.id),
    });
    const result = this.graphSender
      ? await this.graphSender(payload)
      : await this.whatsapp.graphCall('POST', `/${phoneNumberId}/messages`, payload, CAMPAIGN_SEND_DEFAULTS.requestTimeoutMs);
    const outcome = classifyGraphResult(result);
    await this.applyOutcome(campaign, row.id, attempt, outcome);
    return outcome;
  }

  private async markFailed(recipientId: string, code: string, reason: string, campaignId: string, attempt: number) {
    await this.prisma.whatsAppCampaignRecipient.updateMany({
      where: { id: recipientId, submissionStatus: 'PROCESSING' },
      data: { submissionStatus: 'FAILED', failureCode: code, failureReason: reason.slice(0, 500), failedAt: new Date(), leaseExpiresAt: null },
    });
    await this.recordApiEvent(campaignId, recipientId, attempt, 'api_rejected', code, reason);
  }

  private recordApiEvent(
    campaignId: string,
    recipientId: string,
    attempt: number,
    eventType: string,
    errorCode?: string | null,
    errorMessage?: string | null,
    metaMessageId?: string | null,
    payload?: Record<string, unknown> | null,
  ) {
    return this.prisma.whatsAppMessageEvent.createMany({
      data: [
        {
          campaignId,
          recipientId,
          metaMessageId: metaMessageId ?? null,
          source: 'API',
          eventType,
          eventTimestamp: new Date(),
          errorCode: errorCode ?? null,
          errorMessage: errorMessage?.slice(0, 500) ?? null,
          payload: (payload ?? undefined) as Prisma.InputJsonValue | undefined,
          eventKey: `api:${recipientId}:${attempt}:${eventType}`,
        },
      ],
      skipDuplicates: true,
    });
  }

  /** Persists the provider response and moves the recipient to its next state. */
  async applyOutcome(campaign: Pick<LeasedCampaign, 'id' | 'maxAttempts'>, recipientId: string, attempt: number, outcome: SendOutcome) {
    const now = new Date();
    switch (outcome.kind) {
      case 'ACCEPTED': {
        try {
          await this.prisma.whatsAppCampaignRecipient.updateMany({
            // UNCERTAIN is included: a slow response can arrive after recovery already parked the row.
            where: { id: recipientId, submissionStatus: { in: ['PROCESSING', 'UNCERTAIN'] } },
            data: {
              submissionStatus: 'SUBMITTED',
              metaMessageId: outcome.messageId,
              submittedAt: now,
              providerResponse: (sanitizeProviderResponse(outcome.raw) ?? undefined) as Prisma.InputJsonValue | undefined,
              failureCode: null,
              failureReason: null,
              leaseExpiresAt: null,
              nextAttemptAt: null,
            },
          });
        } catch (err) {
          if ((err as { code?: string }).code !== 'P2002') throw err;
          this.logger.error(`Duplicate Meta message id for recipient ${recipientId}`);
        }
        await this.recordApiEvent(campaign.id, recipientId, attempt, 'api_accepted', null, null, outcome.messageId);
        await this.events.attachOrphans(recipientId, campaign.id, outcome.messageId).catch((err) =>
          this.logger.warn(`Orphan replay failed: ${err instanceof Error ? err.message : String(err)}`),
        );
        return;
      }
      case 'PERMANENT': {
        await this.prisma.whatsAppCampaignRecipient.updateMany({
          where: { id: recipientId, submissionStatus: { in: ['PROCESSING', 'UNCERTAIN'] } },
          data: {
            submissionStatus: 'FAILED',
            failureCode: outcome.code,
            failureReason: outcome.message,
            failedAt: now,
            providerResponse: (sanitizeProviderResponse(outcome.raw) ?? undefined) as Prisma.InputJsonValue | undefined,
            leaseExpiresAt: null,
            nextAttemptAt: null,
          },
        });
        await this.recordApiEvent(campaign.id, recipientId, attempt, 'api_rejected', outcome.code, outcome.message);
        return;
      }
      case 'RETRYABLE': {
        if (attempt >= campaign.maxAttempts) {
          await this.prisma.whatsAppCampaignRecipient.updateMany({
            where: { id: recipientId, submissionStatus: 'PROCESSING' },
            data: {
              submissionStatus: 'FAILED',
              failureCode: outcome.code,
              failureReason: `Gave up after ${attempt} attempts: ${outcome.message}`.slice(0, 500),
              failedAt: now,
              providerResponse: (sanitizeProviderResponse(outcome.raw) ?? undefined) as Prisma.InputJsonValue | undefined,
              leaseExpiresAt: null,
              nextAttemptAt: null,
            },
          });
          await this.recordApiEvent(campaign.id, recipientId, attempt, 'api_rejected', outcome.code, `Retries exhausted: ${outcome.message}`);
          return;
        }
        const delay = Math.max(computeBackoffMs(attempt), outcome.retryAfterMs ?? 0);
        await this.prisma.whatsAppCampaignRecipient.updateMany({
          where: { id: recipientId, submissionStatus: 'PROCESSING' },
          data: {
            submissionStatus: 'QUEUED',
            nextAttemptAt: new Date(now.getTime() + delay),
            failureCode: outcome.code,
            failureReason: outcome.message,
            leaseExpiresAt: null,
            apiCallStartedAt: null,
          },
        });
        await this.recordApiEvent(campaign.id, recipientId, attempt, 'api_retry_scheduled', outcome.code, `${outcome.message} (retry in ${Math.round(delay / 1000)}s)`);
        return;
      }
      case 'BLOCKER': {
        // Not the recipient's fault: put it back untouched and do not count the attempt.
        await this.prisma.whatsAppCampaignRecipient.updateMany({
          where: { id: recipientId, submissionStatus: 'PROCESSING' },
          data: {
            submissionStatus: 'QUEUED',
            attemptCount: { decrement: 1 },
            leaseExpiresAt: null,
            apiCallStartedAt: null,
            failureCode: outcome.code,
            failureReason: outcome.message.slice(0, 500),
          },
        });
        await this.recordApiEvent(campaign.id, recipientId, attempt, 'api_retry_scheduled', outcome.code, `Campaign paused: ${outcome.message}`);
        return;
      }
      case 'UNCERTAIN': {
        await this.prisma.whatsAppCampaignRecipient.updateMany({
          where: { id: recipientId, submissionStatus: 'PROCESSING' },
          data: {
            submissionStatus: 'UNCERTAIN',
            failureCode: outcome.code,
            failureReason: `Outcome unknown: ${outcome.message}. Not retried automatically to avoid sending twice.`.slice(0, 500),
            providerResponse: (sanitizeProviderResponse(outcome.raw) ?? undefined) as Prisma.InputJsonValue | undefined,
            leaseExpiresAt: null,
          },
        });
        await this.recordApiEvent(campaign.id, recipientId, attempt, 'api_uncertain', outcome.code, outcome.message);
        return;
      }
    }
  }
}
