/**
 * Post-PR #66 hardening: idempotency key/claim rules, delivery-status lifecycle, reschedule template
 * URL guard, outcome handling. In-memory only — no database, no Graph/Meta call.
 * (The same rules against real PostgreSQL: pg-test/whatsapp-idempotency.pg.test.ts.)
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InterviewWhatsAppService } from './interview-whatsapp.service';
import {
  CONFIRMED_HOLD_MS,
  UNCONFIRMED_HOLD_MS,
  idempotencyKeyFor,
  isUniqueViolation,
  judgeExistingClaim,
} from './whatsapp-idempotency.util';
import { canTransition, deriveDeliveryState, statusesBelow, storedStatusFromMeta } from './whatsapp-delivery.util';
import { judgeTemplateUrl } from './whatsapp-template-url.util';
import { WhatsAppService, maskPhone } from './whatsapp.service';
import { WhatsAppWebhookService } from './whatsapp.webhook.service';

type Row = Record<string, any>;
const IV = '11111111-2222-4333-8444-555555555555';
const PROD = 'https://careerbridge.example';
const DEV = 'https://dev.careerbridge.example';

describe('idempotency key', () => {
  const base = { to: '919800000001', messageType: 'interview_confirmation', interviewId: IV, candidateId: 'c1', payloadJson: '{"a":1}' };
  it('is stable and distinguishes recipient, type, interview, candidate and payload (reschedule / reminder kinds)', () => {
    const key = idempotencyKeyFor(base);
    assert.equal(key, idempotencyKeyFor({ ...base }));
    assert.match(key, /^[0-9a-f]{64}$/);
    for (const change of [
      { to: '919800000002' },
      { messageType: 'interview_reminder_2h' },
      { interviewId: '99999999-2222-4333-8444-555555555555' },
      { candidateId: 'c2' },
      { payloadJson: '{"a":2}' }, // e.g. rescheduled date/time
    ]) {
      assert.notEqual(idempotencyKeyFor({ ...base, ...change }), key, JSON.stringify(change));
    }
  });
  it('field boundaries cannot be forged by concatenation', () => {
    assert.notEqual(
      idempotencyKeyFor({ ...base, to: '91980', messageType: '0000001x' }),
      idempotencyKeyFor({ ...base, to: '919800000001', messageType: 'x' }),
    );
  });
  it('recognises only Prisma unique violations', () => {
    assert.equal(isUniqueViolation({ code: 'P2002' }), true);
    assert.equal(isUniqueViolation({ code: 'P1001' }), false);
    assert.equal(isUniqueViolation(new Error('x')), false);
    assert.equal(isUniqueViolation(null), false);
  });
});

describe('judgeExistingClaim', () => {
  const at = (ms: number) => new Date(Date.now() - ms);
  const claim = (status: string, ageMs: number) => ({ id: 'r', status, createdAt: at(ageMs), whatsappMessageId: null });
  it('confirmed (SENT/DELIVERED/READ): duplicate inside the hold, retire after', () => {
    for (const status of ['SENT', 'DELIVERED', 'READ']) {
      assert.equal(judgeExistingClaim(claim(status, CONFIRMED_HOLD_MS - 60_000)), 'confirmed_duplicate');
      assert.equal(judgeExistingClaim(claim(status, CONFIRMED_HOLD_MS + 60_000)), 'retire');
    }
  });
  it('QUEUED (in flight or unknown outcome): held for 24h, never released early', () => {
    assert.equal(judgeExistingClaim(claim('QUEUED', 5_000)), 'unconfirmed_duplicate');
    assert.equal(judgeExistingClaim(claim('QUEUED', UNCONFIRMED_HOLD_MS - 60_000)), 'unconfirmed_duplicate');
    assert.equal(judgeExistingClaim(claim('QUEUED', UNCONFIRMED_HOLD_MS + 60_000)), 'retire');
  });
  it('anything else holding a key is retired', () => {
    assert.equal(judgeExistingClaim(claim('FAILED', 1)), 'retire');
  });
});

describe('delivery status lifecycle', () => {
  it('maps Meta statuses; unknown ones are ignored', () => {
    assert.equal(storedStatusFromMeta('sent'), 'SENT');
    assert.equal(storedStatusFromMeta('delivered'), 'DELIVERED');
    assert.equal(storedStatusFromMeta('read'), 'READ');
    assert.equal(storedStatusFromMeta('failed'), 'FAILED');
    assert.equal(storedStatusFromMeta('deleted'), null);
    assert.equal(storedStatusFromMeta(undefined), null);
  });
  it('only moves forward: QUEUED < SENT < FAILED < DELIVERED < READ', () => {
    assert.equal(canTransition('QUEUED', 'SENT'), true);
    assert.equal(canTransition('SENT', 'DELIVERED'), true);
    assert.equal(canTransition('DELIVERED', 'READ'), true);
    assert.equal(canTransition('FAILED', 'DELIVERED'), true, 'a genuine receipt beats an earlier failure');
    for (const [from, to] of [['DELIVERED', 'SENT'], ['READ', 'DELIVERED'], ['READ', 'FAILED'], ['DELIVERED', 'FAILED'], ['FAILED', 'SENT'], ['SENT', 'SENT']] as const) {
      assert.equal(canTransition(from, to), false, `${from} → ${to}`);
    }
    assert.equal(canTransition('RECEIVED', 'DELIVERED'), false, 'inbound rows are not delivery-tracked');
    assert.deepEqual(statusesBelow('SENT'), ['QUEUED']);
    assert.deepEqual(statusesBelow('READ').sort(), ['DELIVERED', 'FAILED', 'QUEUED', 'SENT']);
  });
  it('API-level state: SENT is ACCEPTED, never DELIVERED; QUEUED+ambiguous is UNKNOWN', () => {
    assert.equal(deriveDeliveryState({ status: 'SENT' }), 'ACCEPTED');
    assert.equal(deriveDeliveryState({ status: 'QUEUED' }), 'QUEUED');
    assert.equal(deriveDeliveryState({ status: 'QUEUED', errorJson: '{"ambiguous":true}' }), 'UNKNOWN');
    assert.equal(deriveDeliveryState({ status: 'QUEUED', errorJson: 'not json' }), 'QUEUED');
    assert.equal(deriveDeliveryState({ status: 'DELIVERED' }), 'DELIVERED');
    assert.equal(deriveDeliveryState({ status: 'READ' }), 'READ');
    assert.equal(deriveDeliveryState({ status: 'FAILED' }), 'FAILED');
    assert.equal(deriveDeliveryState({ status: 'weird' }), 'UNKNOWN');
  });
});

describe('applyDeliveryStatus (in-memory)', () => {
  function make(rows: Row[]) {
    const prisma = {
      whatsAppMessage: {
        findFirst: async ({ where }: Row) => rows.find((r) => r.whatsappMessageId === where.whatsappMessageId && r.direction === where.direction) ?? null,
        updateMany: async ({ where, data }: Row) => {
          const hit = rows.filter((r) => r.id === where.id && where.status.in.includes(r.status));
          hit.forEach((r) => Object.assign(r, data));
          return { count: hit.length };
        },
      },
    };
    return new WhatsAppService({ get: () => undefined } as any, prisma as any);
  }
  it('walks sent → delivered → read and ignores late/duplicate/unknown callbacks', async () => {
    const row: Row = { id: 'r1', whatsappMessageId: 'w1', direction: 'OUTBOUND', status: 'QUEUED', deliveredAt: null };
    const svc = make([row]);
    assert.equal((await svc.applyDeliveryStatus('w1', 'sent')).applied, true);
    assert.equal((await svc.applyDeliveryStatus('w1', 'delivered', '1800000000')).applied, true);
    assert.equal(row.deliveredAt.getTime(), 1_800_000_000_000);
    assert.equal((await svc.applyDeliveryStatus('w1', 'delivered')).applied, false);
    assert.equal((await svc.applyDeliveryStatus('w1', 'sent')).applied, false);
    assert.equal((await svc.applyDeliveryStatus('w1', 'failed')).applied, false);
    assert.equal(row.status, 'DELIVERED');
    assert.equal((await svc.applyDeliveryStatus('w1', 'read')).applied, true);
    assert.equal(row.status, 'READ');
    const unknown = await svc.applyDeliveryStatus('nope', 'delivered');
    assert.deepEqual([unknown.matched, unknown.applied], [false, false]);
  });
  it('a stale read that lost the race to a higher status does not overwrite it', async () => {
    const row: Row = { id: 'r1', whatsappMessageId: 'w1', direction: 'OUTBOUND', status: 'SENT', deliveredAt: null };
    const svc = make([row]);
    // Simulate: the row is READ by the time the conditional UPDATE of a slower `delivered` runs.
    const real = (svc as any).prisma.whatsAppMessage.findFirst;
    (svc as any).prisma.whatsAppMessage.findFirst = async (args: Row) => {
      const seen = await real(args);
      const snapshot = { ...seen };
      row.status = 'READ';
      return snapshot;
    };
    const res = await svc.applyDeliveryStatus('w1', 'delivered');
    assert.equal(res.applied, false);
    assert.equal(row.status, 'READ');
  });
});

describe('webhook status handling', () => {
  function make(outcome: Row) {
    const events: Row[] = [];
    const updates: Row[] = [];
    const whatsapp = { applyDeliveryStatus: async () => outcome, events: { push: (e: Row) => events.push(e) } };
    const prisma = { whatsAppMessage: { updateMany: async (a: Row) => (updates.push(a), { count: 1 }) } };
    const svc = new WhatsAppWebhookService(prisma as any, whatsapp as any, { get: () => undefined } as any, {} as any, {} as any);
    return { svc, events, updates };
  }
  const failed = { id: 'wamid.HBgMOTE5ODAwMDAwMDAxFQIAERgSABCDEF', status: 'failed', errors: [{ code: 131026, title: 'Undeliverable', message: 'x' }] };
  it('unknown message id: ignored — no event, no write', async () => {
    const { svc, events, updates } = make({ matched: false, applied: false });
    await (svc as any).handleStatus(failed);
    assert.deepEqual([events.length, updates.length], [0, 0]);
  });
  it('duplicate / late callback: ignored — the stored failure reason is not rewritten, no event', async () => {
    const { svc, events, updates } = make({ matched: true, applied: false });
    await (svc as any).handleStatus(failed);
    assert.deepEqual([events.length, updates.length], [0, 0]);
  });
  it('applied failure: reason stored only on the FAILED row; event shows a masked id', async () => {
    const { svc, events, updates } = make({ matched: true, applied: true });
    await (svc as any).handleStatus(failed);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].where.status, 'FAILED');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'MESSAGE_FAILED');
    assert.ok(!events[0].summary.includes('HBgMOTE5ODAw'), 'wamid embeds the recipient number');
    assert.ok(!JSON.stringify(events[0].detail).includes('HBgMOTE5ODAw'));
  });
});

describe('interview status is not relabelled by duplicate / unconfirmed sends', () => {
  async function run(sent: Row) {
    const updates: Row[] = [];
    const interview = {
      id: IV,
      status: 'SCHEDULED',
      notes: null,
      candidateId: 'c1',
      scheduledAt: new Date(),
      durationMin: 30,
      timezone: 'Asia/Kolkata',
      application: { candidate: { firstName: 'Asha' }, job: { title: 'Eng', employer: { companyName: 'Acme' } } },
    };
    const svc = new InterviewWhatsAppService(
      { employerInterview: { findUnique: async () => interview, update: async (a: Row) => (updates.push(a.data), a) } } as any,
      { events: { push: () => undefined }, sendInterviewInvitation: async () => sent, sendMeetingLink: async () => ({ ok: true }) } as any,
      { resolveNotifyPhone: () => '919800000001' } as any,
      {} as any,
      { get: () => undefined } as any,
    );
    await svc.sendInvitationNow(IV, 'reschedule');
    return updates;
  }
  it('definite outcomes still update', async () => {
    assert.deepEqual(await run({ ok: true, outcome: 'accepted' }), [{ whatsappStatus: 'RESCHEDULE_INVITE_SENT' }]);
    assert.deepEqual(await run({ ok: false, outcome: 'rejected' }), [{ whatsappStatus: 'RESCHEDULE_INVITE_FAILED' }]);
    assert.deepEqual(await run({ ok: false, outcome: 'unavailable' }), [{ whatsappStatus: 'RESCHEDULE_INVITE_FAILED' }]);
  });
  it('duplicate / ambiguous leave the earlier status alone', async () => {
    assert.deepEqual(await run({ ok: false, outcome: 'ambiguous' }), []);
    assert.deepEqual(await run({ ok: false, outcome: 'duplicate' }), []);
    assert.deepEqual(await run({ ok: true, outcome: 'duplicate' }), []);
  });
});

describe('reschedule template URL guard — judgeTemplateUrl', () => {
  const template = (url: string, over: Row = {}) => ({
    name: 'interview_reschedule',
    language: 'en',
    status: 'APPROVED',
    components: [{ type: 'BODY' }, { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Choose', url }] }],
    ...over,
  });
  const ask = (templates: unknown) =>
    judgeTemplateUrl(templates, { name: 'interview_reschedule', language: 'en', expectedPrefix: `${PROD}/interviews/reschedule/` });
  it('accepts the production site (www / scheme / case are not significant)', () => {
    assert.deepEqual(ask([template(`${PROD}/interviews/reschedule/{{1}}`)]), { ok: true });
    assert.deepEqual(ask([template('https://WWW.CareerBridge.example/interviews/reschedule/{{1}}')]), { ok: true });
  });
  it('rejects the DEV site, another host or another path', () => {
    assert.deepEqual(ask([template(`${DEV}/interviews/reschedule/{{1}}`)]), { ok: false, reason: 'url_target_mismatch' });
    assert.deepEqual(ask([template('https://evil.example/interviews/reschedule/{{1}}')]), { ok: false, reason: 'url_target_mismatch' });
    assert.deepEqual(ask([template(`${PROD}.evil.example/interviews/reschedule/{{1}}`)]), { ok: false, reason: 'url_target_mismatch' });
    assert.deepEqual(ask([template(`${PROD}/other/{{1}}`)]), { ok: false, reason: 'url_target_mismatch' });
  });
  it('production configuration: the DEV Cloud Run site is blocked, the real site (www or apex) passes', () => {
    // The shape that was found in production: PUBLIC_WEB_URL is the real site, the approved
    // template's button points at the DEV Cloud Run service.
    const prod = { name: 'interview_reschedule_request', language: 'en', expectedPrefix: 'https://www.srsbcareerbridge.com/interviews/reschedule/' };
    const t = (url: string) => [{ ...template(url), name: 'interview_reschedule_request' }];
    assert.deepEqual(judgeTemplateUrl(t('https://careerbridge-web-dev-yo5h6bqrha-el.a.run.app/interviews/reschedule/{{1}}'), prod), {
      ok: false,
      reason: 'url_target_mismatch',
    });
    assert.deepEqual(judgeTemplateUrl(t('https://srsbcareerbridge.in/interviews/reschedule/{{1}}'), prod), { ok: false, reason: 'url_target_mismatch' });
    assert.deepEqual(judgeTemplateUrl(t('https://www.srsbcareerbridge.com/interviews/reschedule/{{1}}'), prod), { ok: true });
    assert.deepEqual(judgeTemplateUrl(t('https://srsbcareerbridge.com/interviews/reschedule/{{1}}'), prod), { ok: true });
  });
  it('rejects missing / unapproved / button-less templates and unreadable answers', () => {
    assert.deepEqual(ask([]), { ok: false, reason: 'template_not_found' });
    assert.deepEqual(ask([template(`${PROD}/interviews/reschedule/{{1}}`, { language: 'hi' })]), { ok: false, reason: 'template_not_found' });
    assert.deepEqual(ask([template(`${PROD}/interviews/reschedule/{{1}}`, { status: 'PAUSED' })]), { ok: false, reason: 'template_not_approved' });
    assert.deepEqual(ask([{ ...template('x'), components: [{ type: 'BODY' }] }]), { ok: false, reason: 'no_url_button' });
    assert.deepEqual(ask(undefined), { ok: false, reason: 'lookup_failed' });
  });
});

describe('reschedule request link — every branch', () => {
  type Meta = 'ok' | 'refused_window' | 'timeout';
  function make(opts: { cta: Meta; template?: Meta; templateUrl?: string; lookup?: 'ok' | 'fail'; env?: Row; claim?: Row }) {
    const sent: Row[] = [];
    const lookups: string[] = [];
    const rows: Row[] = [];
    const env: Row = {
      WHATSAPP_PHONE_NUMBER_ID: '1',
      WHATSAPP_DISPLAY_PHONE: '+919800000099',
      WHATSAPP_BUSINESS_ACCOUNT_ID: 'waba',
      PUBLIC_WEB_URL: PROD,
      ...opts.env,
    };
    const prisma = {
      whatsAppMessage: {
        findFirst: async () => null,
        create: async ({ data }: Row) => {
          if (opts.claim) throw opts.claim;
          const row = { id: `r${rows.length}`, createdAt: new Date(), ...data };
          rows.push(row);
          return row;
        },
        update: async ({ where, data }: Row) => Object.assign(rows.find((r) => r.id === where.id)!, data),
        findUnique: async () => null,
        updateMany: async () => ({ count: 0 }),
      },
    };
    const svc = new WhatsAppService({ get: (k: string, d?: unknown) => env[k] ?? d } as any, prisma as any);
    (svc as any).graphGet = async (path: string) => {
      lookups.push(path);
      if (opts.lookup === 'fail') return { ok: false, data: { error: { message: 'boom' } } };
      return {
        ok: true,
        data: {
          data: [
            {
              name: 'interview_reschedule',
              language: 'en',
              status: 'APPROVED',
              components: [{ type: 'BUTTONS', buttons: [{ type: 'URL', url: opts.templateUrl ?? `${PROD}/interviews/reschedule/{{1}}` }] }],
            },
          ],
        },
      };
    };
    (svc as any).graphPost = async (_p: string, payload: Row) => {
      sent.push(payload);
      const mode = payload.type === 'template' ? opts.template ?? 'ok' : opts.cta;
      if (mode === 'timeout') return { ok: false, ambiguous: true, data: { error: { message: 'timeout' } } };
      if (mode === 'refused_window') return { ok: false, status: 400, data: { error: { code: 131047, message: 're-engagement' } } };
      return { ok: true, status: 200, data: { messages: [{ id: `wamid.${sent.length}` }] } };
    };
    const input = { to: '+919800000001', interviewId: IV, url: `${PROD}/interviews/reschedule/${IV}`, candidateId: 'c1' };
    return { svc, sent, lookups, rows, input };
  }
  const kinds = (sent: Row[]) => sent.map((p) => p.type);

  it('CTA accepted: one interactive message, no template, no lookup', async () => {
    const { svc, sent, lookups, input } = make({ cta: 'ok' });
    const res = await svc.sendRescheduleRequestLink(input);
    assert.equal(res.ok, true);
    assert.deepEqual(kinds(sent), ['interactive']);
    assert.equal(lookups.length, 0);
  });
  it('CTA unconfirmed (timeout): nothing follows it', async () => {
    const { svc, sent, input } = make({ cta: 'timeout' });
    const res = await svc.sendRescheduleRequestLink(input);
    assert.equal((res as any).outcome, 'ambiguous');
    assert.deepEqual(kinds(sent), ['interactive']);
  });
  it('CTA duplicate: nothing is sent at all, and no template follows', async () => {
    const dup = Object.assign(new Error('Unique'), { code: 'P2002' });
    const { svc, sent, input } = make({ cta: 'ok', claim: dup });
    (svc as any).prisma.whatsAppMessage.findUnique = async () => ({ id: 'old', status: 'QUEUED', createdAt: new Date(), whatsappMessageId: null });
    const res = await svc.sendRescheduleRequestLink(input);
    assert.equal((res as any).outcome, 'duplicate');
    assert.equal(sent.length, 0);
  });
  it('CTA unavailable (database error): fails closed, no template', async () => {
    const { svc, sent, input } = make({ cta: 'ok', claim: new Error('db down') });
    const res = await svc.sendRescheduleRequestLink(input);
    assert.equal((res as any).outcome, 'unavailable');
    assert.equal(sent.length, 0);
  });
  it('CTA refused + template verified for THIS site: template is sent with the interview id suffix', async () => {
    const { svc, sent, lookups, input } = make({ cta: 'refused_window' });
    const res = await svc.sendRescheduleRequestLink(input);
    assert.equal(res.ok, true);
    assert.deepEqual(kinds(sent), ['interactive', 'template']);
    assert.equal(lookups.length, 1);
    assert.match(lookups[0], /^\/waba\/message_templates\?name=interview_reschedule&/);
    assert.equal(sent[1].template.components[0].parameters[0].text, IV);
  });
  it('CTA refused + template points at the DEV site: BLOCKED, nothing sent to the candidate', async () => {
    const { svc, sent, input } = make({ cta: 'refused_window', templateUrl: `${DEV}/interviews/reschedule/{{1}}` });
    const res = await svc.sendRescheduleRequestLink(input);
    assert.equal(res.ok, false);
    assert.equal((res as any).error.error.code, 'TEMPLATE_URL_UNVERIFIED');
    assert.deepEqual(kinds(sent), ['interactive'], 'only the refused CTA reached the Graph API');
  });
  it('template lookup fails (Meta down / bad token): fails closed', async () => {
    const { svc, sent, input } = make({ cta: 'refused_window', lookup: 'fail' });
    const res = await svc.sendRescheduleRequestLink(input);
    assert.equal(res.ok, false);
    assert.equal((res as any).error.error.message, 'lookup_failed');
    assert.deepEqual(kinds(sent), ['interactive']);
  });
  it('business-account id missing: fails closed', async () => {
    const { svc, sent, input } = make({ cta: 'refused_window', env: { WHATSAPP_BUSINESS_ACCOUNT_ID: '' } });
    const res = await svc.sendRescheduleRequestLink(input);
    assert.equal((res as any).error.error.message, 'verification_not_configured');
    assert.deepEqual(kinds(sent), ['interactive']);
  });
  it('a DEV-configured server (PUBLIC_WEB_URL=dev) rejects a PROD-pointing template too (symmetry)', async () => {
    const { svc, input } = make({ cta: 'refused_window', env: { PUBLIC_WEB_URL: DEV } });
    const res = await svc.sendRescheduleRequestLink(input);
    assert.equal((res as any).error.error.message, 'url_target_mismatch');
  });
  it('verification can be switched off explicitly (WHATSAPP_VERIFY_TEMPLATE_URLS=false)', async () => {
    const { svc, sent, lookups, input } = make({ cta: 'refused_window', templateUrl: `${DEV}/x`, env: { WHATSAPP_VERIFY_TEMPLATE_URLS: 'false' } });
    const res = await svc.sendRescheduleRequestLink(input);
    assert.equal(res.ok, true);
    assert.equal(lookups.length, 0);
    assert.deepEqual(kinds(sent), ['interactive', 'template']);
  });
  it('the verdict is cached: a second reschedule does not hit Meta again', async () => {
    const { svc, lookups, input } = make({ cta: 'refused_window' });
    await svc.sendRescheduleRequestLink(input);
    await svc.sendRescheduleRequestLink({ ...input, interviewId: '99999999-2222-4333-8444-555555555555' });
    assert.equal(lookups.length, 1);
  });
  it('the guard applies to the template only: the Flow and CTA payloads carry their own per-environment URL', async () => {
    const { svc, sent, input } = make({ cta: 'ok', templateUrl: `${DEV}/x` });
    await svc.sendRescheduleRequestLink(input);
    assert.equal(sent[0].interactive.action.parameters.url, input.url);
  });
});

describe('log hygiene', () => {
  it('maskPhone keeps only the last two digits', () => {
    assert.equal(maskPhone('+91 98000 00001'), '***01');
    assert.equal(maskPhone('12'), '***');
  });
});
