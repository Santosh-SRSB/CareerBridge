import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../../prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  extractStatusEvents,
  reconcileEvent,
  recipientIdFromOpaque,
  type NormalizedStatusEvent,
  type RecipientLifecycle,
} from './campaign-reconcile.util';
import type { WhatsAppWebhookBody } from '../whatsapp.types';

export type StatusIngestResult = 'applied' | 'duplicate' | 'orphan' | 'other_module';

type LockedRecipient = {
  id: string;
  campaignId: string;
  submissionStatus: string;
  deliveryStatus: string;
  submittedAt: Date | null;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
  failureCode: string | null;
  failureReason: string | null;
  metaMessageId: string | null;
};

/**
 * Webhook side of campaign tracking. Called by the existing WhatsApp webhook handler (one webhook, one
 * signature check); it only records what Meta actually reported.
 */
@Injectable()
export class CampaignEventsService {
  private readonly logger = new Logger(CampaignEventsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Ingests every status in a webhook body; returns how each was handled. */
  async ingestWebhookBody(body: WhatsAppWebhookBody): Promise<StatusIngestResult[]> {
    const results: StatusIngestResult[] = [];
    for (const event of extractStatusEvents(body)) {
      try {
        results.push(await this.ingest(event));
      } catch (err) {
        this.logger.error(`Campaign status ingest failed for ${event.metaMessageId}: ${err instanceof Error ? err.message : String(err)}`);
        throw err; // surfaces as a non-200 so Meta redelivers; events are idempotent.
      }
    }
    return results;
  }

  async ingest(event: NormalizedStatusEvent, receivedAt = new Date()): Promise<StatusIngestResult> {
    let recipient = await this.prisma.whatsAppCampaignRecipient.findUnique({
      where: { metaMessageId: event.metaMessageId },
      select: { id: true, campaignId: true },
    });

    if (!recipient) {
      // A submission whose HTTP response we never saw (UNCERTAIN) is matched through the callback data we sent.
      const hinted = recipientIdFromOpaque(event.opaqueData);
      if (hinted) {
        const linked = await this.prisma.whatsAppCampaignRecipient.updateMany({
          where: { id: hinted, metaMessageId: null },
          data: { metaMessageId: event.metaMessageId },
        });
        const row = await this.prisma.whatsAppCampaignRecipient.findUnique({
          where: { id: hinted },
          select: { id: true, campaignId: true, metaMessageId: true },
        });
        if (row && (linked.count > 0 || row.metaMessageId === event.metaMessageId)) recipient = row;
      }
    }

    if (!recipient) {
      // Not ours (interview messages use whatsapp_messages): leave those to the existing handler.
      const legacy = await this.prisma.whatsAppMessage.findUnique({
        where: { whatsappMessageId: event.metaMessageId },
        select: { id: true },
      });
      if (legacy) return 'other_module';
      // Unknown message: keep the event. The status can arrive before the worker stored the message id.
      const inserted = await this.insertEvent(event, null, null, receivedAt);
      return inserted ? 'orphan' : 'duplicate';
    }

    const inserted = await this.insertEvent(event, recipient.campaignId, recipient.id, receivedAt);
    if (!inserted) return 'duplicate';
    await this.applyToRecipient(recipient.id, event, receivedAt);
    return 'applied';
  }

  private async insertEvent(
    event: NormalizedStatusEvent,
    campaignId: string | null,
    recipientId: string | null,
    receivedAt: Date,
  ) {
    const created = await this.prisma.whatsAppMessageEvent.createMany({
      data: [
        {
          campaignId,
          recipientId,
          metaMessageId: event.metaMessageId,
          source: 'WEBHOOK',
          eventType: event.type,
          eventTimestamp: event.at,
          receivedAt,
          errorCode: event.errorCode,
          errorMessage: event.errorMessage,
          opaqueData: event.opaqueData,
          payload: event.payload as Prisma.InputJsonValue,
          eventKey: event.eventKey,
        },
      ],
      skipDuplicates: true,
    });
    return created.count > 0;
  }

  /** Row-locked read-modify-write, so concurrent or out-of-order webhooks cannot lose an update. */
  private async applyToRecipient(recipientId: string, event: NormalizedStatusEvent, receivedAt: Date) {
    await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<LockedRecipient[]>`
        SELECT id, campaign_id AS "campaignId", submission_status AS "submissionStatus", delivery_status AS "deliveryStatus",
               submitted_at AS "submittedAt", sent_at AS "sentAt", delivered_at AS "deliveredAt", read_at AS "readAt",
               failed_at AS "failedAt", failure_code AS "failureCode", failure_reason AS "failureReason",
               meta_message_id AS "metaMessageId"
        FROM whatsapp_campaign_recipients WHERE id = ${recipientId} FOR UPDATE
      `;
      const current = rows[0];
      if (!current) return;
      const { update, changed } = reconcileEvent(current as RecipientLifecycle, event, receivedAt);
      if (!changed) return;
      await tx.whatsAppCampaignRecipient.update({
        where: { id: recipientId },
        data: {
          ...(update.submissionStatus !== undefined ? { submissionStatus: update.submissionStatus as string } : {}),
          ...(update.deliveryStatus !== undefined ? { deliveryStatus: update.deliveryStatus as string } : {}),
          ...(update.submittedAt !== undefined ? { submittedAt: update.submittedAt } : {}),
          ...(update.sentAt !== undefined ? { sentAt: update.sentAt } : {}),
          ...(update.deliveredAt !== undefined ? { deliveredAt: update.deliveredAt } : {}),
          ...(update.readAt !== undefined ? { readAt: update.readAt } : {}),
          ...(update.failedAt !== undefined ? { failedAt: update.failedAt } : {}),
          ...(update.failureCode !== undefined ? { failureCode: update.failureCode } : {}),
          ...(update.failureReason !== undefined ? { failureReason: update.failureReason } : {}),
          // A webhook proves the message exists: a lease or retry timer on it is now meaningless.
          ...(update.submissionStatus === 'SUBMITTED' ? { leaseExpiresAt: null, nextAttemptAt: null } : {}),
        },
      });
    });
  }

  /**
   * After the worker stores a message id, apply webhooks that arrived before it was known
   * (Meta can report "sent" within milliseconds of accepting the request).
   */
  async attachOrphans(recipientId: string, campaignId: string, metaMessageId: string) {
    const orphans = await this.prisma.whatsAppMessageEvent.findMany({
      where: { metaMessageId, recipientId: null, campaignId: null, source: 'WEBHOOK' },
      orderBy: { eventTimestamp: 'asc' },
    });
    for (const orphan of orphans) {
      await this.prisma.whatsAppMessageEvent.update({ where: { id: orphan.id }, data: { recipientId, campaignId } });
      await this.applyToRecipient(
        recipientId,
        {
          metaMessageId,
          type: orphan.eventType as NormalizedStatusEvent['type'],
          at: orphan.eventTimestamp,
          errorCode: orphan.errorCode,
          errorMessage: orphan.errorMessage,
          opaqueData: orphan.opaqueData,
          eventKey: orphan.eventKey,
          payload: {},
        },
        orphan.receivedAt,
      );
    }
    return orphans.length;
  }

  /** Housekeeping: webhook statuses that never matched anything are not kept forever. */
  async pruneOrphans(olderThanDays = 7) {
    const cutoff = new Date(Date.now() - olderThanDays * 86_400_000);
    const result = await this.prisma.whatsAppMessageEvent.deleteMany({
      where: { campaignId: null, recipientId: null, receivedAt: { lt: cutoff } },
    });
    return result.count;
  }
}
