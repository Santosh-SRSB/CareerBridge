/**
 * Integration test against a real PostgreSQL database (never the production one).
 *
 *   CAMPAIGNS_IT_DATABASE_URL=postgresql://user@localhost:5432/scratch npm run test:campaigns:integration -w api
 *
 * The database must already have the project schema plus the whatsapp_campaigns migration. Skipped when the
 * variable is not set. Meta is mocked: no real WhatsApp message is ever sent.
 */
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';

const DB_URL = process.env.CAMPAIGNS_IT_DATABASE_URL;
if (DB_URL) process.env.DATABASE_URL = DB_URL;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ExcelJS = require('exceljs');

type Svc = {
  prisma: any;
  campaigns: any;
  worker: any;
  events: any;
  exportsSvc: any;
  templates: any;
  settings: any;
  enqueued: Array<{ payload: any; at?: Date }>;
  sent: Array<{ to: string; params: string[]; opaque: string }>;
  setSender: (fn: (payload: any) => Promise<any>) => void;
};

const ADMIN = { id: 'it-admin-1', role: 'PLATFORM_ADMIN' };
const OTHER_ADMIN = { id: 'it-admin-2', role: 'PLATFORM_ADMIN' };
const SUPER = { id: 'it-super-1', role: 'SUPER_ADMIN' };

const csv = (rows: string[][]) => Buffer.from(rows.map((r) => r.join(',')).join('\n'), 'utf8');
const ok = (id: string) => ({ httpStatus: 200, body: { messages: [{ id }], contacts: [{ wa_id: '1' }] } });
const metaError = (httpStatus: number, code: number, message: string) => ({ httpStatus, body: { error: { code, message } } });
const status = (id: string, s: string, ts: number, extra: Record<string, unknown> = {}) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ value: { statuses: [{ id, status: s, timestamp: String(ts), ...extra }] } }] }],
});

describe('WhatsApp campaigns (PostgreSQL integration, mocked Meta)', { skip: !DB_URL }, () => {
  let s: Svc;
  let templateId: string;
  let seq = 0;
  const wamid = () => `wamid.IT${Date.now()}${++seq}`;

  before(async () => {
    const { ConfigService } = await import('@nestjs/config');
    const { PrismaService } = await import('../../prisma/prisma.service');
    const { CampaignConfigService } = await import('./campaign-config.service');
    const { CampaignConsentService } = await import('./campaign-consent.service');
    const { CampaignTemplatesService } = await import('./campaign-templates.service');
    const { CampaignEventsService } = await import('./campaign-events.service');
    const { CampaignWorkerService } = await import('./campaign-worker.service');
    const { CampaignsService } = await import('./campaigns.service');
    const { CampaignExportService } = await import('./campaign-export.service');

    const prisma = new PrismaService();
    await prisma.$connect();
    // Prisma loads the developer's .env: make sure no real Meta credentials can reach these tests.
    for (const key of Object.keys(process.env)) if (key.startsWith('WHATSAPP_') || key.startsWith('GCP_') || key.startsWith('CLOUD_TASKS_')) delete process.env[key];
    const config = new ConfigService({ WHATSAPP_PHONE_NUMBER_ID: '111', WHATSAPP_ACCESS_TOKEN: 'test-token' });
    const whatsapp: any = { getDisplayPhone: () => null, fetchMessageTemplates: async () => ({ configured: false }) };
    const enqueued: Svc['enqueued'] = [];
    const cloudTasks: any = { enqueueWhatsAppJob: async (payload: any, _fn: unknown, at?: Date) => void enqueued.push({ payload, at }) };
    const settings = new CampaignConfigService(prisma, config);
    const consent = new CampaignConsentService(prisma, whatsapp);
    const templates = new CampaignTemplatesService(prisma, whatsapp, config);
    const events = new CampaignEventsService(prisma);
    const worker = new CampaignWorkerService(prisma, config, settings, whatsapp, cloudTasks, events, consent);
    const campaigns = new CampaignsService(prisma, settings, consent, templates, worker, cloudTasks);
    const exportsSvc = new CampaignExportService(prisma, campaigns);
    const sent: Svc['sent'] = [];
    s = { prisma, campaigns, worker, events, exportsSvc, templates, settings, enqueued, sent, setSender: () => undefined };
    s.setSender = (fn) => {
      worker.graphSender = async (payload: any) => {
        sent.push({
          to: payload.to,
          params: (payload.template.components?.[0]?.parameters ?? []).map((p: any) => p.text),
          opaque: payload.biz_opaque_callback_data,
        });
        return fn(payload);
      };
    };

    await prisma.whatsAppMessageEvent.deleteMany({ where: { metaMessageId: { startsWith: 'wamid.UNKNOWN-' } } });
    // Tests accept unknown numbers on the admin's attestation (the platform-opt-in policy is covered in unit tests).
    await settings.update(SUPER, { unknownNumberPolicy: 'ADMIN_ATTESTATION', ratePerSecond: 80, concurrency: 5 });
  });

  after(async () => {
    if (!s) return;
    await s.prisma.whatsAppCampaign.deleteMany({ where: { createdById: { in: [ADMIN.id, OTHER_ADMIN.id, SUPER.id] } } });
    await s.prisma.whatsAppCampaignTemplate.deleteMany({ where: { name: { startsWith: 'it_template_' } } });
    await s.prisma.whatsAppMessageEvent.deleteMany({ where: { metaMessageId: { startsWith: 'wamid.UNKNOWN-' } } });
    await s.prisma.platformSetting.deleteMany({ where: { key: { startsWith: 'whatsapp_campaign.' } } });
    await s.prisma.$disconnect();
  });

  async function newCampaign(rows: string[][], opts: { key?: string; templateReady?: boolean; actor?: any } = {}) {
    const actor = opts.actor ?? ADMIN;
    const detail = await s.campaigns.createFromUpload(
      actor,
      { originalname: 'people.csv', buffer: csv([['Candidate Name', 'Phone Number', 'City'], ...rows]) },
      { idempotencyKey: opts.key, defaultCountry: 'IN' },
    );
    const id = detail.campaign.id as string;
    if (opts.templateReady !== false) {
      await s.campaigns.configure(actor, id, {
        templateId,
        variables: { '1': { source: 'CANDIDATE_NAME', fallback: 'there' } },
      });
    }
    return id;
  }

  async function confirmed(rows: string[][], actor: any = ADMIN) {
    const id = await newCampaign(rows, { actor });
    await s.campaigns.confirm(actor, id, { name: `Campaign ${id.slice(0, 6)}`, idempotencyKey: `confirm-${id}`, consentAttested: true });
    return id;
  }

  const recipients = (id: string) => s.prisma.whatsAppCampaignRecipient.findMany({ where: { campaignId: id }, orderBy: { rowNumber: 'asc' } });

  it('seeds the submitted template as Pending Review and not executable', async () => {
    const seeded = await s.prisma.whatsAppCampaignTemplate.findFirst({ where: { name: 'careerbridge_multiple_opportunities' } });
    assert.ok(seeded);
    assert.equal(seeded.status, 'PENDING_REVIEW');
    assert.equal(seeded.active, false);
    assert.equal(seeded.ctaUrl, 'https://careerbridge.srsb.in');
    const presented = s.templates.present(seeded);
    assert.equal(presented.executable, false);
    await assert.rejects(() => s.templates.assertExecutable(seeded.id, SUPER), /not approved|Pending|approved/i);
  });

  it('refuses to send with a pending template, then runs once an approved template is activated', async () => {
    const created = await s.templates.create(SUPER, { name: `it_template_${Date.now()}`, language: 'en' });
    templateId = created.id;
    await s.templates.update(SUPER, templateId, { bodyText: 'Hi {{1}}, new roles are open on CareerBridge.', headerText: 'HIRING ALERT', ctaLabel: 'Apply Now', ctaUrl: 'https://careerbridge.srsb.in' });

    const id = await newCampaign([['Asha', '9876543210', 'Pune']]);
    await assert.rejects(
      () => s.campaigns.confirm(ADMIN, id, { name: 'Blocked', idempotencyKey: 'blocked-attempt-1', consentAttested: true }),
      (err: any) => err.getStatus?.() === 422,
    );
    assert.equal((await s.prisma.whatsAppCampaign.findUnique({ where: { id } })).status, 'DRAFT');
    assert.equal((await s.prisma.whatsAppCampaignRecipient.count({ where: { campaignId: id, submissionStatus: { not: 'NOT_QUEUED' } } })), 0);

    // No WABA id configured: approval must be recorded explicitly, confirmed, and is audited.
    await s.templates.update(SUPER, templateId, { status: 'APPROVED', confirmApprovedByMeta: true });
    const activated = await s.templates.activate(SUPER, templateId, { confirmManualApproval: true });
    assert.equal(activated.executable ?? activated.template?.executable, true);
    await s.campaigns.discardDraft(ADMIN, id);
  });

  it('reads the real approval status from Meta when a WABA id is configured and re-checks it at send time', async () => {
    const { ConfigService } = await import('@nestjs/config');
    const { CampaignTemplatesService } = await import('./campaign-templates.service');
    let metaStatus = 'PENDING';
    let reachable = true;
    const name = `it_template_${Date.now()}_live`;
    const fakeWhatsapp: any = {
      fetchMessageTemplates: async () =>
        reachable
          ? {
              configured: true,
              ok: true,
              templates: [
                {
                  id: 'meta-1',
                  name,
                  status: metaStatus,
                  category: 'MARKETING',
                  language: 'en',
                  components: [
                    { type: 'HEADER', format: 'TEXT', text: 'HIRING ALERT' },
                    { type: 'BODY', text: 'Hi {{1}}, roles are open.' },
                    { type: 'FOOTER', text: 'Your Career. Your Opportunity. Your Bridge.' },
                    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Apply Now', url: 'https://careerbridge.srsb.in' }] },
                  ],
                },
              ],
            }
          : { configured: true, ok: false, message: 'timeout' },
    };
    const live = new CampaignTemplatesService(s.prisma, fakeWhatsapp, new ConfigService({ WHATSAPP_BUSINESS_ACCOUNT_ID: 'waba-1' }));
    const created = await live.create(SUPER, { name, language: 'en' });

    // Pending on Meta: not executable, and an admin cannot force it live.
    await assert.rejects(() => live.activate(SUPER, created.id, { confirmManualApproval: true }), (e: any) => e.getStatus?.() === 422);
    await assert.rejects(() => live.assertExecutable(created.id, SUPER), (e: any) => e.getStatus?.() === 422);
    assert.equal((await s.prisma.whatsAppCampaignTemplate.findUnique({ where: { id: created.id } })).status, 'PENDING_REVIEW');

    // Approved on Meta: status, body and CTA are read from Meta, then activation works without a deployment.
    metaStatus = 'APPROVED';
    const activated = await live.activate(SUPER, created.id, {});
    assert.equal(activated.status, 'APPROVED');
    assert.equal(activated.statusSource, 'META');
    assert.equal(activated.bodyText, 'Hi {{1}}, roles are open.');
    assert.equal(activated.ctaLabel, 'Apply Now');
    assert.equal(activated.bodyVariableCount, 1);
    assert.ok((await live.assertExecutable(created.id, SUPER)).active);

    // Paused by Meta after activation, or Meta unreachable: sending is refused (fail closed).
    metaStatus = 'PAUSED';
    await assert.rejects(() => live.assertExecutable(created.id, SUPER), (e: any) => e.getStatus?.() === 422);
    metaStatus = 'APPROVED';
    reachable = false;
    await assert.rejects(() => live.assertExecutable(created.id, SUPER), /could not be verified/);
  });

  it('validates the file: normalises, dedupes, rejects, and never drops a row silently', async () => {
    const id = await newCampaign([
      ['Asha', '98765 43210', 'Pune'],
      ['Asha again', '+91 98765-43210', 'Pune'],
      ['Bob', '+1 202 555 0143', 'NYC'],
      ['Chitra', '12345', 'X'],
      ['Dev', '', 'Y'],
      ['Eve', '+44 7911 123456', 'London'],
    ]);
    const rows = await recipients(id);
    assert.equal(rows.length, 6);
    const by = (name: string) => rows.find((r: any) => r.rawData['Candidate Name'] === name);
    assert.equal(by('Asha').phoneE164, '+919876543210');
    assert.equal(by('Asha').validationStatus, 'VALID');
    assert.equal(by('Asha again').validationStatus, 'DUPLICATE');
    assert.equal(by('Bob').phoneE164, '+12025550143');
    assert.equal(by('Chitra').validationStatus, 'INVALID');
    assert.equal(by('Dev').validationReason, 'MISSING_PHONE');
    assert.equal(by('Eve').validationStatus, 'VALID');
    // The partial unique index is the database-level backstop for "one valid phone per campaign".
    await assert.rejects(() =>
      s.prisma.whatsAppCampaignRecipient.update({ where: { id: by('Asha again').id }, data: { validationStatus: 'VALID' } }),
    );
    const summary = (await s.campaigns.detail(ADMIN, id)).validation;
    assert.equal(summary.totalRows, 6);
    assert.equal(summary.invalid, 2);
    assert.equal(summary.duplicates, 1);
    await s.campaigns.discardDraft(ADMIN, id);
  });

  it('requires explicit attestation, is idempotent, and one admin cannot touch another admin’s campaign', async () => {
    const id = await newCampaign([['Asha', '9876543210', 'Pune']]);
    await assert.rejects(
      () => s.campaigns.confirm(ADMIN, id, { name: 'Needs attest', idempotencyKey: 'attest-key-001', consentAttested: false }),
      (err: any) => err.response?.code === 'CONSENT_ATTESTATION_REQUIRED',
    );
    await assert.rejects(() => s.campaigns.detail(OTHER_ADMIN, id), (err: any) => err.getStatus?.() === 403);
    assert.ok(await s.campaigns.detail(SUPER, id));

    const first = await s.campaigns.confirm(ADMIN, id, { name: 'Idempotent', idempotencyKey: 'confirm-idem-repeat', consentAttested: true });
    assert.equal(first.campaign.status, 'QUEUED');
    const replay = await s.campaigns.confirm(ADMIN, id, { name: 'Idempotent', idempotencyKey: 'confirm-idem-repeat', consentAttested: true });
    assert.equal(replay.idempotentReplay, true);
    await assert.rejects(
      () => s.campaigns.confirm(ADMIN, id, { name: 'Idempotent', idempotencyKey: 'confirm-idem-other', consentAttested: true }),
      (err: any) => err.getStatus?.() === 409,
    );
    const queuedTasks = s.enqueued.filter((e) => e.payload.campaignId === id);
    assert.ok(queuedTasks.length >= 1);

    // Upload idempotency.
    const a = await s.campaigns.createFromUpload(ADMIN, { originalname: 'x.csv', buffer: csv([['Phone'], ['9876500001']]) }, { idempotencyKey: 'upload-key-0001' });
    const b = await s.campaigns.createFromUpload(ADMIN, { originalname: 'x.csv', buffer: csv([['Phone'], ['9876500001']]) }, { idempotencyKey: 'upload-key-0001' });
    assert.equal(a.campaign.id, b.campaign.id);
    await s.campaigns.discardDraft(ADMIN, a.campaign.id);
  });

  it('sends each recipient exactly once, persists responses, and completes', async () => {
    s.sent.length = 0;
    const ids = new Map<string, string>();
    s.setSender(async (payload) => {
      const id = wamid();
      ids.set(payload.to, id);
      return ok(id);
    });
    const id = await confirmed([
      ['Asha', '9876543211', 'Pune'],
      ['Bob', '+1 202 555 0144', 'NYC'],
      ['Chitra', '9876543212', 'Pune'],
      ['Dup', '9876543211', 'Pune'],
      ['Bad', 'abc', 'Pune'],
    ]);
    // Two workers racing for the same campaign: the lease plus SKIP LOCKED must still give one send per recipient.
    await Promise.all([s.worker.dispatch(id), s.worker.dispatch(id)]);
    await s.worker.dispatch(id);

    assert.equal(s.sent.length, 3, 'one Graph call per eligible recipient');
    assert.equal(new Set(s.sent.map((x) => x.to)).size, 3);
    assert.ok(s.sent.every((x) => x.opaque.startsWith('cbr:')));
    assert.deepEqual(s.sent.find((x) => x.to === '12025550144')!.params, ['Bob']);

    const rows = await recipients(id);
    const valid = rows.filter((r: any) => r.validationStatus === 'VALID');
    assert.equal(valid.length, 3);
    for (const r of valid) {
      assert.equal(r.submissionStatus, 'SUBMITTED');
      assert.equal(r.deliveryStatus, 'NONE', 'API acceptance is not delivery');
      assert.ok(r.metaMessageId);
      assert.ok(r.submittedAt);
      assert.equal(r.sentAt, null);
      assert.equal(r.attemptCount, 1);
      assert.ok(r.providerResponse);
    }
    assert.equal((await s.prisma.whatsAppCampaign.findUnique({ where: { id } })).status, 'COMPLETED');
    const stats = (await s.campaigns.detail(ADMIN, id)).campaign.stats;
    assert.equal(stats.recipients, 3);
    assert.equal(stats.submitted, 3);
    assert.equal(stats.delivered, 0);
    assert.equal(stats.pending, 3);
  });

  it('reconciles webhooks: out-of-order, duplicate, late failure, early webhook and unknown message', async () => {
    const id0 = wamid();
    s.setSender(async () => ok(id0));
    const id = await confirmed([['Webhook Wendy', '9876543221', 'Pune']]);
    await s.worker.dispatch(id);
    const [r] = (await recipients(id)).filter((x: any) => x.validationStatus === 'VALID');
    assert.equal(r.metaMessageId, id0);

    const t = Math.floor(Date.now() / 1000);
    // read arrives before delivered and sent.
    assert.deepEqual(await s.events.ingestWebhookBody(status(id0, 'read', t + 5, { biz_opaque_callback_data: `cbr:${r.id}` })), ['applied']);
    await s.events.ingestWebhookBody(status(id0, 'delivered', t + 3));
    await s.events.ingestWebhookBody(status(id0, 'sent', t + 1));
    // exact duplicate (Meta retry)
    assert.deepEqual(await s.events.ingestWebhookBody(status(id0, 'sent', t + 1)), ['duplicate']);
    // failed after delivered must not downgrade the message
    await s.events.ingestWebhookBody(status(id0, 'failed', t + 9, { errors: [{ code: 131026, title: 'Undeliverable' }] }));

    let row = await s.prisma.whatsAppCampaignRecipient.findUnique({ where: { id: r.id } });
    assert.equal(row.deliveryStatus, 'READ');
    assert.equal(row.readAt.getTime(), (t + 5) * 1000);
    assert.equal(row.deliveredAt.getTime(), (t + 3) * 1000);
    assert.equal(row.sentAt.getTime(), (t + 1) * 1000);
    assert.equal(row.failedAt, null);
    const eventCount = await s.prisma.whatsAppMessageEvent.count({ where: { recipientId: r.id } });
    assert.ok(eventCount >= 5);

    // unknown message: stored, not fabricated into any campaign
    assert.deepEqual(await s.events.ingestWebhookBody(status('wamid.UNKNOWN-1', 'delivered', t)), ['orphan']);
    assert.equal(await s.prisma.whatsAppMessageEvent.count({ where: { metaMessageId: 'wamid.UNKNOWN-1', recipientId: null } }), 1);

    // Meta can report "sent" before our HTTP response is processed: the event must be replayed onto the recipient.
    const fast = wamid();
    s.setSender(async () => {
      await s.events.ingestWebhookBody(status(fast, 'sent', t + 20));
      return ok(fast);
    });
    const id2 = await confirmed([['Fast Farah', '9876543222', 'Pune']]);
    await s.worker.dispatch(id2);
    const [fastRow] = (await recipients(id2)).filter((x: any) => x.validationStatus === 'VALID');
    assert.equal(fastRow.deliveryStatus, 'SENT');
    assert.equal(fastRow.sentAt.getTime(), (t + 20) * 1000);

    // A failed webhook for a never-delivered message is recorded with Meta's own error.
    const failing = wamid();
    s.setSender(async () => ok(failing));
    const id3 = await confirmed([['Fail Farhan', '9876543223', 'Pune']]);
    await s.worker.dispatch(id3);
    await s.events.ingestWebhookBody(status(failing, 'failed', t + 30, { errors: [{ code: 131026, title: 'Message undeliverable' }] }));
    const [failRow] = (await recipients(id3)).filter((x: any) => x.validationStatus === 'VALID');
    assert.equal(failRow.deliveryStatus, 'FAILED');
    assert.equal(failRow.failureCode, '131026');
    assert.match(failRow.failureReason, /undeliverable/i);
    const stats = await s.campaigns.statsFor(id3);
    assert.equal(stats.failed, 1);
    assert.equal(stats.pending, 0);
  });

  it('retries transient failures with backoff, fails permanent ones once, parks uncertain ones, pauses on blockers', async () => {
    const calls = new Map<string, number>();
    s.setSender(async (payload) => {
      const to = payload.to as string;
      const n = (calls.get(to) ?? 0) + 1;
      calls.set(to, n);
      if (to === '919876543231') return n === 1 ? metaError(503, 131016, 'Service unavailable') : ok(wamid());
      if (to === '919876543232') return metaError(400, 131026, 'Message undeliverable');
      if (to === '919876543233') return { httpStatus: 0, body: null, networkError: { message: 'socket hang up', phase: 'unknown' } };
      return ok(wamid());
    });
    const id = await confirmed([
      ['Retry Ria', '9876543231', 'Pune'],
      ['Perm Pia', '9876543232', 'Pune'],
      ['Unsure Uma', '9876543233', 'Pune'],
      ['Fine Fay', '9876543234', 'Pune'],
    ]);
    await s.worker.dispatch(id);

    let rows = await recipients(id);
    const get = (name: string) => rows.find((r: any) => r.rawData['Candidate Name'] === name);
    assert.equal(get('Retry Ria').submissionStatus, 'QUEUED');
    assert.ok(get('Retry Ria').nextAttemptAt.getTime() > Date.now(), 'exponential backoff is scheduled in the future');
    assert.equal(get('Retry Ria').attemptCount, 1);
    assert.equal(get('Perm Pia').submissionStatus, 'FAILED');
    assert.equal(get('Perm Pia').failureCode, '131026');
    assert.equal(get('Unsure Uma').submissionStatus, 'UNCERTAIN');
    assert.equal(get('Fine Fay').submissionStatus, 'SUBMITTED');
    assert.equal((await s.prisma.whatsAppCampaign.findUnique({ where: { id } })).status, 'PROCESSING');
    const later = s.enqueued.filter((e) => e.payload.campaignId === id).at(-1)!;
    assert.ok(later.at && later.at.getTime() > Date.now(), 'the next pass is scheduled for the retry time');

    // Not due yet: nothing is sent.
    const before = calls.size;
    await s.worker.dispatch(id);
    assert.equal(calls.get('919876543231'), 1);
    assert.equal(calls.get('919876543233'), 1, 'uncertain recipients are never retried automatically');

    // Make the retry due: it succeeds on attempt 2 and the campaign completes (the uncertain row is terminal).
    await s.prisma.whatsAppCampaignRecipient.update({ where: { id: get('Retry Ria').id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await s.worker.dispatch(id);
    rows = await recipients(id);
    assert.equal(get('Retry Ria').submissionStatus, 'SUBMITTED');
    assert.equal(rows.find((r: any) => r.rawData['Candidate Name'] === 'Retry Ria').attemptCount, 2);
    assert.equal(calls.size, before);
    assert.equal((await s.prisma.whatsAppCampaign.findUnique({ where: { id } })).status, 'COMPLETED');

    // The uncertain message is resolved by its webhook through the callback data, without a second send.
    const uncertain = rows.find((r: any) => r.rawData['Candidate Name'] === 'Unsure Uma');
    const late = wamid();
    await s.events.ingestWebhookBody(status(late, 'delivered', Math.floor(Date.now() / 1000), { biz_opaque_callback_data: `cbr:${uncertain.id}` }));
    const resolved = await s.prisma.whatsAppCampaignRecipient.findUnique({ where: { id: uncertain.id } });
    assert.equal(resolved.metaMessageId, late);
    assert.equal(resolved.submissionStatus, 'SUBMITTED');
    assert.equal(resolved.deliveryStatus, 'DELIVERED');
    assert.equal(calls.get('919876543233'), 1);

    // A token problem is not the recipient's fault: pause, keep the recipient queued, do not burn an attempt.
    s.setSender(async () => metaError(401, 190, 'Invalid OAuth access token'));
    const blocked = await confirmed([['Block Bela', '9876543241', 'Pune'], ['Block Bina', '9876543242', 'Pune']]);
    await s.worker.dispatch(blocked);
    const campaign = await s.prisma.whatsAppCampaign.findUnique({ where: { id: blocked } });
    assert.equal(campaign.status, 'PAUSED');
    assert.match(campaign.pausedReason, /Paused automatically/);
    const blockedRows = (await recipients(blocked)).filter((r: any) => r.validationStatus === 'VALID');
    assert.ok(blockedRows.every((r: any) => ['QUEUED'].includes(r.submissionStatus) && r.attemptCount === 0));
  });

  it('recovers recipients abandoned by a crashed worker without duplicating possible sends', async () => {
    s.setSender(async () => ok(wamid()));
    const id = await confirmed([['Crash Cara', '9876543251', 'Pune'], ['Crash Cleo', '9876543252', 'Pune']]);
    const [a, b] = (await recipients(id)).filter((r: any) => r.validationStatus === 'VALID');
    const past = new Date(Date.now() - 60_000);
    // a: claimed but the API call never started. b: the API call started and the worker died.
    await s.prisma.whatsAppCampaignRecipient.update({ where: { id: a.id }, data: { submissionStatus: 'PROCESSING', leaseExpiresAt: past } });
    await s.prisma.whatsAppCampaignRecipient.update({ where: { id: b.id }, data: { submissionStatus: 'PROCESSING', leaseExpiresAt: past, apiCallStartedAt: past, attemptCount: 1 } });
    await s.prisma.whatsAppCampaign.update({ where: { id }, data: { status: 'PROCESSING', workerLeaseUntil: past } });

    const swept = await s.worker.recoverAll();
    assert.ok(swept.recovered >= 1);
    s.sent.length = 0;
    await s.worker.dispatch(id);
    const rows = await s.prisma.whatsAppCampaignRecipient.findMany({ where: { id: { in: [a.id, b.id] } } });
    assert.equal(rows.find((r: any) => r.id === a.id).submissionStatus, 'SUBMITTED');
    const uncertain = rows.find((r: any) => r.id === b.id);
    assert.equal(uncertain.submissionStatus, 'UNCERTAIN');
    assert.equal(uncertain.failureCode, 'OUTCOME_UNKNOWN');
    assert.equal(s.sent.length, 1, 'only the never-started recipient was sent');
  });

  it('serves overview, date filters, recipient filters, search and paginated lists from persisted data', async () => {
    const overview = await s.campaigns.overview(ADMIN, { preset: 'today' });
    assert.ok(overview.totals.campaigns >= 5);
    assert.ok(overview.totals.recipients >= overview.totals.submitted);
    assert.equal(overview.chart.length, 1);
    assert.equal(overview.chart[0].recipients, overview.totals.recipients);
    const yesterday = await s.campaigns.overview(ADMIN, { preset: 'yesterday' });
    assert.equal(yesterday.totals.campaigns, 0);
    await assert.rejects(() => s.campaigns.overview(ADMIN, { preset: 'custom', from: '2026-12-10', to: '2026-12-01' }), (e: any) => e.getStatus?.() === 400);
    // Another admin sees none of it; Super Admin sees everything.
    assert.equal((await s.campaigns.overview(OTHER_ADMIN, { preset: 'today' })).totals.campaigns, 0);
    assert.ok((await s.campaigns.overview(SUPER, { preset: 'today' })).totals.campaigns >= overview.totals.campaigns);

    const list = await s.campaigns.list(ADMIN, { preset: 'today', page: 1, pageSize: 2 });
    assert.equal(list.items.length, 2);
    assert.ok(list.pagination.total > 2);

    const withDelivery = list.items.length ? await s.prisma.whatsAppCampaignRecipient.findFirst({ where: { deliveryStatus: 'READ' } }) : null;
    assert.ok(withDelivery);
    const read = await s.campaigns.recipients(ADMIN, withDelivery.campaignId, { filter: 'read', page: 1, pageSize: 10 });
    assert.equal(read.items.length, 1);
    assert.equal(read.items[0].metaMessageId, withDelivery.metaMessageId);
    const byPhone = await s.campaigns.recipients(ADMIN, withDelivery.campaignId, { search: '98765 4322', page: 1, pageSize: 10 });
    assert.ok(byPhone.items.length >= 1);
    const byId = await s.campaigns.recipients(ADMIN, withDelivery.campaignId, { search: withDelivery.metaMessageId.slice(5, 20), page: 1, pageSize: 10 });
    assert.equal(byId.items.length, 1);
  });

  it('exports persisted records as streamed Excel with text phones and real timestamps only', async () => {
    const delivered = await s.prisma.whatsAppCampaignRecipient.findFirst({ where: { deliveryStatus: 'READ' } });
    const campaignId = delivered.campaignId as string;

    const download = async (run: (res: any) => Promise<void>) => {
      const stream = new PassThrough();
      const chunks: Buffer[] = [];
      stream.on('data', (c) => chunks.push(c));
      const headers: Record<string, string> = {};
      const res: any = Object.assign(stream, { setHeader: (k: string, v: string) => void (headers[k.toLowerCase()] = v) });
      await run(res);
      await new Promise((r) => (stream.writableEnded ? r(null) : stream.once('finish', r)));
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.concat(chunks));
      return { wb, headers };
    };

    const { wb, headers } = await download((res) => s.exportsSvc.exportCampaign(ADMIN, campaignId, 'delivered', res));
    assert.match(headers['content-disposition'], /attachment; filename=".*delivered.*\.xlsx"/);
    const ws = wb.worksheets[0];
    const head = (ws.getRow(1).values as string[]).slice(1);
    for (const col of ['Candidate Name', 'Phone', 'Campaign Name', 'Template Name', 'API Submission Status', 'Actual Message Status', 'Meta Message ID', 'Failure Code', 'Failure Reason', 'Created At', 'Submitted At', 'Sent At', 'Delivered At', 'Read At']) {
      assert.ok(head.includes(col), `missing column ${col}`);
    }
    assert.equal(ws.rowCount, 2);
    const row = ws.getRow(2);
    const cell = (name: string) => row.getCell(head.indexOf(name) + 1).value;
    assert.equal(typeof cell('Phone'), 'string');
    assert.match(String(cell('Phone')), /^\+\d+$/);
    assert.equal(cell('Meta Message ID'), delivered.metaMessageId);
    assert.match(String(cell('Read At')), /IST$/);

    // Pending report contains no delivered row; failed/invalid/duplicates come from the same persisted rows.
    const failed = await download((res) => s.exportsSvc.exportCampaign(ADMIN, campaignId, 'failed', res));
    assert.equal(failed.wb.worksheets[0].rowCount, 1 + (await s.prisma.whatsAppCampaignRecipient.count({ where: { campaignId, OR: [{ submissionStatus: 'FAILED' }, { deliveryStatus: 'FAILED' }] } })));

    const invalid = await download((res) => s.exportsSvc.exportCampaign(ADMIN, campaignId, 'invalid', res));
    const invalidCount = await s.prisma.whatsAppCampaignRecipient.count({ where: { campaignId, validationStatus: 'INVALID' } });
    assert.equal(invalid.wb.worksheets[0].rowCount, 1 + invalidCount);

    const validation = await download((res) => s.exportsSvc.exportValidationReport(ADMIN, campaignId, res));
    assert.equal(validation.wb.worksheets[0].rowCount, 1 + (await s.prisma.whatsAppCampaignRecipient.count({ where: { campaignId } })));

    // Filtered history report covers every campaign in range, not one page.
    const filtered = await download((res) => s.exportsSvc.exportFiltered(ADMIN, { preset: 'today' }, 'complete', res));
    const expected = await s.prisma.whatsAppCampaignRecipient.count({ where: { campaign: { createdById: ADMIN.id, status: { not: 'DRAFT' } } } });
    assert.equal(filtered.wb.worksheets[0].rowCount, 1 + expected);

    // Authorization and audit trail.
    await assert.rejects(() => s.exportsSvc.exportCampaign(OTHER_ADMIN, campaignId, 'complete', new PassThrough() as any), (e: any) => e.getStatus?.() === 403);
    assert.ok((await s.prisma.whatsAppCampaignExport.count({ where: { requestedBy: ADMIN.id, status: 'COMPLETED' } })) >= 5);
    assert.ok((await s.prisma.auditLog.count({ where: { userId: ADMIN.id, action: 'WHATSAPP_CAMPAIGN_REPORT_DOWNLOADED' } })) >= 5);
  });
});
