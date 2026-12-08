import { Module } from '@nestjs/common';
import { CloudTasksService } from '../common/tasks/cloud-tasks.service';
import { InterviewAvailabilityModule } from '../interview-availability/interview-availability.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { WhatsAppController } from './whatsapp.controller';
import { WhatsAppAdminController } from './whatsapp.admin.controller';
import { WhatsAppService } from './whatsapp.service';
import { WhatsAppWebhookService } from './whatsapp.webhook.service';
import { InterviewWhatsAppService } from './interview-whatsapp.service';
import { CampaignsController } from './campaigns/campaigns.controller';
import { CampaignsService } from './campaigns/campaigns.service';
import { CampaignWorkerService } from './campaigns/campaign-worker.service';
import { CampaignEventsService } from './campaigns/campaign-events.service';
import { CampaignExportService } from './campaigns/campaign-export.service';
import { CampaignTemplatesService } from './campaigns/campaign-templates.service';
import { CampaignConsentService } from './campaigns/campaign-consent.service';
import { CampaignConfigService } from './campaigns/campaign-config.service';

@Module({
  imports: [NotificationsModule, InterviewAvailabilityModule],
  controllers: [WhatsAppController, WhatsAppAdminController, CampaignsController],
  providers: [
    WhatsAppService,
    WhatsAppWebhookService,
    InterviewWhatsAppService,
    CloudTasksService,
    CampaignConfigService,
    CampaignConsentService,
    CampaignTemplatesService,
    CampaignEventsService,
    CampaignWorkerService,
    CampaignsService,
    CampaignExportService,
  ],
  exports: [WhatsAppService, WhatsAppWebhookService, InterviewWhatsAppService],
})
export class WhatsAppModule {}
