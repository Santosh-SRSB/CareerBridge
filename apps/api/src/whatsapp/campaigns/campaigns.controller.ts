import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { UserType } from '../../prisma/client';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { XLSX_MIME, contentDisposition } from '../../admin/admin-report-export';
import { CampaignsService } from './campaigns.service';
import { CampaignExportService, isExportKind } from './campaign-export.service';
import { CampaignTemplatesService } from './campaign-templates.service';
import { CampaignConsentService } from './campaign-consent.service';
import { CampaignConfigService, type ActorContext } from './campaign-config.service';
import { CampaignWorkerService } from './campaign-worker.service';
import { fileLimitsFromEnv } from './campaign-file.util';
import { isRecipientFilter } from './campaign-stats.util';
import {
  ActivateTemplateDto,
  AddSuppressionDto,
  ConfigureCampaignDto,
  ConfirmCampaignDto,
  CreateTemplateDto,
  UpdateSettingsDto,
  UpdateTemplateDto,
} from './campaigns.dto';

type AuthUser = { id: string; role?: string; email?: string };

function toInt(raw: string | undefined, fallback: number, min: number, max: number) {
  const n = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function actorFrom(user: AuthUser, req: Request): ActorContext {
  const requestId = (req.headers['x-request-id'] as string | undefined) || (req as Request & { requestId?: string }).requestId || null;
  return {
    id: user.id,
    role: user.role,
    ip: req.ip ?? null,
    userAgent: (req.headers['user-agent'] as string | undefined) ?? null,
    requestId,
  };
}

/**
 * Admin / Super Admin WhatsApp campaigns. Every route is behind the global JWT guard and RolesGuard.
 * Admins (PLATFORM_ADMIN) manage their own campaigns; Super Admins see everything and additionally own
 * template activation, messaging configuration, suppression list and operations.
 */
@ApiTags('admin-whatsapp-campaigns')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles(UserType.SUPER_ADMIN, UserType.PLATFORM_ADMIN)
@Controller('admin/whatsapp-campaigns')
export class CampaignsController {
  constructor(
    private readonly campaigns: CampaignsService,
    private readonly exports: CampaignExportService,
    private readonly templates: CampaignTemplatesService,
    private readonly consent: CampaignConsentService,
    private readonly settings: CampaignConfigService,
    private readonly worker: CampaignWorkerService,
  ) {}

  // ------------------------------------------------------------------------------- static routes first

  @Get('overview')
  overview(
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Query('preset') preset?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('mine') mine?: string,
  ) {
    return this.campaigns.overview(actorFrom(user, req), { preset, from, to, mine: mine === 'true' });
  }

  @Get('config')
  async config(@CurrentUser() user: AuthUser) {
    const settings = await this.settings.getSettings();
    const limits = fileLimitsFromEnv();
    return {
      enabled: settings.enabled,
      defaultCountry: settings.defaultCountry,
      consentPolicy: settings.unknownNumberPolicy,
      limits: { maxFileBytes: limits.maxBytes, maxRows: limits.maxRows },
      acceptedExtensions: ['.xlsx', '.xls', '.csv'],
      canManage: user.role === 'SUPER_ADMIN',
      // Only non-secret values are ever returned.
      metaLookupConfigured: this.templates.metaLookupConfigured(),
    };
  }

  @Get('sample-file')
  async sampleFile(@Res() res: Response) {
    const buffer = await this.exports.buildSampleWorkbook();
    res.setHeader('Content-Type', XLSX_MIME);
    res.setHeader('Content-Disposition', contentDisposition('careerbridge-whatsapp-campaign-sample.xlsx'));
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).end(buffer);
  }

  @Get('export')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async exportFiltered(
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Res() res: Response,
    @Query('kind') kind?: string,
    @Query('preset') preset?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('mine') mine?: string,
  ) {
    const exportKind = kind || 'complete';
    if (!isExportKind(exportKind)) throw new BadRequestException('Unknown report type.');
    await this.exports.exportFiltered(actorFrom(user, req), { preset, from, to, status, search, mine: mine === 'true' }, exportKind, res);
  }

  @Get('templates')
  async listTemplates() {
    return this.templates.list();
  }

  @Post('templates')
  @Roles(UserType.SUPER_ADMIN)
  createTemplate(@CurrentUser() user: AuthUser, @Req() req: Request, @Body() dto: CreateTemplateDto) {
    return this.templates.create(actorFrom(user, req), dto);
  }

  @Patch('templates/:templateId')
  @Roles(UserType.SUPER_ADMIN)
  updateTemplate(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('templateId') id: string, @Body() dto: UpdateTemplateDto) {
    return this.templates.update(actorFrom(user, req), id, dto);
  }

  @Post('templates/:templateId/sync')
  @Roles(UserType.SUPER_ADMIN)
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  syncTemplate(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('templateId') id: string) {
    return this.templates.syncFromMeta(actorFrom(user, req), id);
  }

  @Post('templates/:templateId/activate')
  @Roles(UserType.SUPER_ADMIN)
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  activateTemplate(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('templateId') id: string, @Body() dto: ActivateTemplateDto) {
    return this.templates.activate(actorFrom(user, req), id, dto);
  }

  @Post('templates/:templateId/deactivate')
  @Roles(UserType.SUPER_ADMIN)
  deactivateTemplate(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('templateId') id: string) {
    return this.templates.deactivate(actorFrom(user, req), id);
  }

  // ------------------------------------------------------------------------------- Super Admin: configuration & operations

  @Get('settings')
  @Roles(UserType.SUPER_ADMIN)
  getSettings() {
    return this.settings.getSettings(true);
  }

  @Patch('settings')
  @Roles(UserType.SUPER_ADMIN)
  updateSettings(@CurrentUser() user: AuthUser, @Req() req: Request, @Body() dto: UpdateSettingsDto) {
    return this.settings.update(actorFrom(user, req), dto);
  }

  @Get('operations')
  @Roles(UserType.SUPER_ADMIN)
  operations() {
    return this.campaigns.operations();
  }

  @Post('operations/recover')
  @Roles(UserType.SUPER_ADMIN)
  @Throttle({ default: { limit: 6, ttl: 60000 } })
  recover() {
    return this.worker.recoverAll();
  }

  @Get('suppressions')
  @Roles(UserType.SUPER_ADMIN)
  suppressions(@Query('search') search?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    return this.consent.listSuppressions({ search: search?.trim() || undefined, page: toInt(page, 1, 1, 100000), pageSize: toInt(pageSize, 25, 1, 100) });
  }

  @Post('suppressions')
  @Roles(UserType.SUPER_ADMIN)
  addSuppression(@CurrentUser() user: AuthUser, @Req() req: Request, @Body() dto: AddSuppressionDto) {
    return this.consent.addSuppression(actorFrom(user, req), dto.phone, dto.note);
  }

  @Delete('suppressions/:suppressionId')
  @Roles(UserType.SUPER_ADMIN)
  removeSuppression(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('suppressionId') id: string) {
    return this.consent.removeSuppression(actorFrom(user, req), id);
  }

  // ------------------------------------------------------------------------------- campaigns

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Query('preset') preset?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('mine') mine?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.campaigns.list(actorFrom(user, req), {
      preset,
      from,
      to,
      status: status || undefined,
      search,
      mine: mine === 'true',
      page: toInt(page, 1, 1, 100000),
      pageSize: toInt(pageSize, 20, 1, 100),
    });
  }

  /** Step 1-2: upload + validate. Accepts .xlsx/.xls/.csv; nothing is written to disk. */
  @Post()
  @ApiConsumes('multipart/form-data')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: fileLimitsFromEnv().maxBytes + 1, files: 1, fields: 10 } }))
  upload(
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @UploadedFile() file: { originalname: string; buffer: Buffer } | undefined,
    @Body('defaultCountry') defaultCountry?: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.campaigns.createFromUpload(actorFrom(user, req), file, { idempotencyKey, defaultCountry });
  }

  @Get(':id')
  detail(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('id') id: string) {
    return this.campaigns.detail(actorFrom(user, req), id);
  }

  /** Steps 3-4: column mapping and template selection. Re-validates the file against the new mapping. */
  @Patch(':id/configure')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  configure(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('id') id: string, @Body() dto: ConfigureCampaignDto) {
    return this.campaigns.configure(actorFrom(user, req), id, dto);
  }

  @Get(':id/preview')
  preview(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('id') id: string) {
    return this.campaigns.preview(actorFrom(user, req), id);
  }

  /** Steps 7-9: explicit confirmation. Sending starts only here. */
  @Post(':id/confirm')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  confirm(
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: ConfirmCampaignDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    if (dto.confirmSend !== true) throw new BadRequestException('Explicit confirmation is required before messages are sent.');
    return this.campaigns.confirm(actorFrom(user, req), id, {
      name: dto.name,
      idempotencyKey: idempotencyKey ?? '',
      consentAttested: dto.consentAttested,
    });
  }

  @Post(':id/pause')
  pause(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('id') id: string) {
    return this.campaigns.pause(actorFrom(user, req), id);
  }

  @Post(':id/resume')
  resume(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('id') id: string) {
    return this.campaigns.resume(actorFrom(user, req), id);
  }

  @Post(':id/cancel')
  cancel(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('id') id: string) {
    return this.campaigns.cancel(actorFrom(user, req), id);
  }

  /** Re-queues recipients whose outcome is unknown. Explicit admin action: it can cause a duplicate message. */
  @Post(':id/requeue-uncertain')
  @Throttle({ default: { limit: 6, ttl: 60000 } })
  requeueUncertain(
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body?: { confirmDuplicateRisk?: boolean },
  ) {
    if (body?.confirmDuplicateRisk !== true) {
      throw new BadRequestException('Explicit confirmation is required: re-queueing unknown-outcome messages can send duplicates.');
    }
    return this.campaigns.requeueUncertain(actorFrom(user, req), id);
  }

  @Delete(':id')
  discard(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('id') id: string) {
    return this.campaigns.discardDraft(actorFrom(user, req), id);
  }

  @Get(':id/recipients')
  recipients(
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Param('id') id: string,
    @Query('filter') filter?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    if (filter && !isRecipientFilter(filter)) throw new BadRequestException('Unknown recipient filter.');
    return this.campaigns.recipients(actorFrom(user, req), id, {
      filter: filter as never,
      search,
      page: toInt(page, 1, 1, 1000000),
      pageSize: toInt(pageSize, 25, 1, 100),
    });
  }

  @Get(':id/recipients/:recipientId/events')
  recipientEvents(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('id') id: string, @Param('recipientId') recipientId: string) {
    return this.campaigns.events(actorFrom(user, req), id, recipientId);
  }

  @Get(':id/validation-report')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async validationReport(@CurrentUser() user: AuthUser, @Req() req: Request, @Param('id') id: string, @Res() res: Response) {
    await this.exports.exportValidationReport(actorFrom(user, req), id, res);
  }

  @Get(':id/export/:kind')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async exportCampaign(
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Param('id') id: string,
    @Param('kind') kind: string,
    @Res() res: Response,
  ) {
    if (!isExportKind(kind)) throw new BadRequestException('Unknown report type.');
    await this.exports.exportCampaign(actorFrom(user, req), id, kind, res);
  }
}
