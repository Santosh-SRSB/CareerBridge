/**
 * Admin WhatsApp endpoints: roles, validation, throttling, recipient allow-list, audit trail.
 * No network, no database, no WhatsApp message is sent.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { consentedWhatsAppNumber } from './interview-lifecycle.util';
import { parseInteractivePayload, simulatedButtonPayload } from './whatsapp.templates';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ReminderDto,
  ResendInviteDto,
  SendInviteDto,
  SendTestDto,
  SimulateWebhookDto,
  WhatsAppAdminController,
} from './whatsapp.admin.controller';

type Row = Record<string, any>;

/** Candidate rows by interview id, as the allow-list lookup sees them. */
type Interviews = Record<string, { whatsappOptIn: boolean; whatsappNumber: string | null }>;

function make(env: Row = {}, interviews: Interviews = {}) {
  const audits: Row[] = [];
  const sends: Row[] = [];
  const calls: string[] = [];
  const lookups: string[] = [];
  const targets: string[] = [];
  const controller = new WhatsAppAdminController(
    {
      sendText: async (i: Row) => (sends.push(i), { ok: true, messageId: 'w', outcome: 'accepted' }),
      sendInterviewInvitation: async (i: Row) => (sends.push(i), { ok: true, messageId: 'w', outcome: 'accepted' }),
      events: { push: () => undefined, list: () => [], clear: () => undefined },
    } as any,
    {
      // The real resolver, so the allow-list check is proven to use the same rule as the services.
      resolveNotifyPhone: (candidate: Row) => consentedWhatsAppNumber(candidate),
      // Records the interview the REAL handler would act on: same payload builder + parser as production.
      simulateButton: async (dto: Row) => {
        const parsed = parseInteractivePayload(simulatedButtonPayload(dto as any));
        targets.push(parsed.action === 'UNKNOWN' ? 'none' : parsed.interviewId ?? 'by-phone');
        return calls.push('simulate'), { handled: true };
      },
      sendReminderNow: async () => (calls.push('reminder'), { ok: true }),
    } as any,
    { sendInvitationNow: async () => (calls.push('resend'), { ok: true }) } as any,
    {
      auditLog: { create: async ({ data }: Row) => audits.push(data) },
      employerInterview: {
        findUnique: async ({ where }: Row) => {
          lookups.push(where.id);
          const candidate = interviews[where.id];
          return candidate ? { application: { candidate } } : null;
        },
      },
    } as any,
    { get: (k: string) => env[k] } as any,
  );
  return { controller, audits, sends, calls, lookups, targets };
}

const errorsOf = async (cls: any, plain: Row) => (await validate(plainToInstance(cls, plain), { whitelist: true, forbidNonWhitelisted: true })).map((e) => e.property);

describe('admin WhatsApp controller — access control', () => {
  it('class-level roles are the three platform staff roles only', () => {
    const roles = Reflect.getMetadata('roles', WhatsAppAdminController) as string[] | undefined;
    assert.deepEqual([...(roles ?? [])].sort(), ['PLATFORM_ADMIN', 'PLATFORM_OPERATOR', 'SUPER_ADMIN']);
    const guards = Reflect.getMetadata('__guards__', WhatsAppAdminController) as unknown[];
    assert.ok(guards?.some((g: any) => g?.name === 'RolesGuard'));
  });

  it('every endpoint that sends or changes an interview has its own, stricter throttle', () => {
    const proto = WhatsAppAdminController.prototype as any;
    for (const name of ['sendTest', 'sendInvitation', 'simulate', 'reminder', 'resend']) {
      assert.equal(Reflect.getMetadata('THROTTLER:LIMITdefault', proto[name]), 20, name);
      assert.equal(Reflect.getMetadata('THROTTLER:TTLdefault', proto[name]), 60_000, name);
    }
  });
});

describe('admin WhatsApp controller — input validation', () => {
  it('accepts what the admin console sends', async () => {
    assert.deepEqual(await errorsOf(SendTestDto, { to: '+919800000099', body: 'hello' }), []);
    assert.deepEqual(await errorsOf(SendTestDto, { to: '+91 98000 00099', body: '' }), []);
    assert.deepEqual(
      await errorsOf(SendInviteDto, {
        candidateName: 'Asha', to: '+919800000099', jobTitle: 'Engineer', interviewDate: '2026-12-20',
        interviewTime: '11:00 AM', interviewId: 'test_1765100000000', durationMin: 20,
      }),
      [],
    );
  });
  it('rejects non-numbers, oversized fields and unknown properties', async () => {
    assert.deepEqual(await errorsOf(SendTestDto, { to: 'abc; DROP TABLE' }), ['to']);
    assert.deepEqual(await errorsOf(SendTestDto, { to: '+919800000099', body: 'x'.repeat(1001) }), ['body']);
    assert.deepEqual(await errorsOf(SendTestDto, { to: '+919800000099', admin: true }), ['admin']);
    assert.ok((await errorsOf(SendInviteDto, { candidateName: 'A'.repeat(101), to: '+919800000099', jobTitle: 'E', interviewDate: 'd', interviewTime: 't', durationMin: 20 })).includes('candidateName'));
    assert.ok((await errorsOf(SendInviteDto, { candidateName: 'Asha', to: '+919800000099', jobTitle: 'Eng', interviewDate: 'd', interviewTime: 't', durationMin: 100000 })).includes('durationMin'));
    assert.ok((await errorsOf(SendInviteDto, { candidateName: 'Asha', to: '+919800000099', jobTitle: 'Eng', interviewDate: 'd', interviewTime: 't', durationMin: 'x' })).includes('durationMin'));
  });
  it('simulate / reminder / resend bodies are validated (resend previously was not)', async () => {
    assert.deepEqual(await errorsOf(SimulateWebhookDto, { action: 'CONFIRM', interviewId: 'abc' }), []);
    assert.deepEqual(await errorsOf(SimulateWebhookDto, { action: 'HACK', interviewId: 'abc' }), ['action']);
    assert.deepEqual(await errorsOf(ReminderDto, { interviewId: 'abc', kind: '24h' }), []);
    assert.deepEqual(await errorsOf(ReminderDto, { interviewId: 'abc', kind: '1h' }), ['kind']);
    assert.deepEqual(await errorsOf(ResendInviteDto, { interviewId: 'abc' }), []);
    assert.deepEqual(await errorsOf(ResendInviteDto, {}), ['interviewId']);
    assert.deepEqual(await errorsOf(ResendInviteDto, { interviewId: { $ne: 1 } }), ['interviewId']);
  });
});

describe('admin WhatsApp controller — recipient allow-list (opt-in)', () => {
  it('unset: behaviour is unchanged', async () => {
    const { controller, sends } = make();
    await controller.sendTest({ to: '+919800000009', body: 'x' } as any, { id: 'u1' });
    assert.equal(sends.length, 1);
  });
  it('set: only listed numbers (any formatting) can be messaged, on both ad-hoc endpoints', async () => {
    const { controller, sends } = make({ WHATSAPP_TEST_ALLOWED_RECIPIENTS: '+91 98000 00099, 9800000001' });
    await controller.sendTest({ to: '919800000099', body: 'x' } as any, { id: 'u1' });
    await controller.sendTest({ to: '98000 00001', body: 'x' } as any, { id: 'u1' });
    assert.equal(sends.length, 2);
    await assert.rejects(() => controller.sendTest({ to: '+919800000009', body: 'x' } as any, { id: 'u1' }), ForbiddenException);
    await assert.rejects(
      () => controller.sendInvitation({ to: '+919800000009', candidateName: 'A', jobTitle: 'E', interviewDate: '2026-12-20', interviewTime: '11:00' } as any, { id: 'u1' }),
      ForbiddenException,
    );
    assert.equal(sends.length, 2, 'nothing reached WhatsApp for a refused recipient');
  });
});

describe('admin WhatsApp controller — allow-list on routes that message an interview\'s candidate', () => {
  const interviews: Interviews = {
    LISTED: { whatsappOptIn: true, whatsappNumber: '9800000001' },
    OTHER: { whatsappOptIn: true, whatsappNumber: '+919800000009' },
    OPTED_OUT: { whatsappOptIn: false, whatsappNumber: '+919800000009' },
    NO_NUMBER: { whatsappOptIn: true, whatsappNumber: null },
  };
  const ALLOW = { WHATSAPP_TEST_ALLOWED_RECIPIENTS: '+91 98000 00001' };
  const routes: Array<[string, string, (c: WhatsAppAdminController, id: string) => Promise<unknown>]> = [
    ['resend', 'resend', (c, id) => c.resend({ interviewId: id }, { id: 'u1' })],
    ['reminder', 'reminder', (c, id) => c.reminder({ interviewId: id, kind: '2h' } as any, { id: 'u1' })],
    ['simulate', 'simulate', (c, id) => c.simulate({ action: 'CONFIRM', interviewId: id } as any, { id: 'u1' })],
  ];

  for (const [label, call, run] of routes) {
    it(`${label}: unset allow-list — unchanged, and no lookup is made`, async () => {
      const { controller, calls, lookups } = make({}, interviews);
      await run(controller, 'OTHER');
      assert.deepEqual(calls, [call]);
      assert.deepEqual(lookups, []);
    });
    it(`${label}: set — the candidate's resolved number must be listed (any formatting)`, async () => {
      const { controller, calls, audits } = make(ALLOW, interviews);
      await run(controller, 'LISTED'); // stored "9800000001" vs allow-list "+91 98000 00001"
      assert.deepEqual(calls, [call]);
      await assert.rejects(() => run(controller, 'OTHER'), ForbiddenException);
      assert.deepEqual(calls, [call], 'nothing reached the service for a refused recipient');
      assert.equal(audits.length, 1, 'a refused call is not audited as performed');
    });
    it(`${label}: set — an interview that would message nobody is left to the service`, async () => {
      const { controller, calls } = make(ALLOW, interviews);
      await run(controller, 'OPTED_OUT'); // no opt-in → resolveNotifyPhone is null → nothing is sent
      await run(controller, 'NO_NUMBER');
      await run(controller, 'MISSING'); // unknown interview
      assert.equal(calls.length, 3);
    });
  }
  it('simulate: the check follows the interview the handler will REALLY act on (no id-shape bypass)', async () => {
    // The handler re-parses "ACTION:<id>[:<iso>]" (trim, split at the first ":", keyword fallback), so an
    // id typed with whitespace / a colon / empty can address a different interview than the one typed.
    const attacks: Array<Row> = [
      { action: 'CONFIRM', interviewId: 'OTHER ' }, // trailing blank is trimmed away → acts on OTHER
      { action: 'DECLINE', interviewId: 'OTHER\n' },
      { action: 'SLOT', interviewId: 'OTHER:x', slotIso: '2026-12-20T05:30:00Z' }, // split at first ":" → OTHER
      { action: 'SLOT', interviewId: 'OTHER:x' }, // no slotIso: "SLOT:OTHER:x" still splits to OTHER
      { action: 'CONFIRM', interviewId: '', fromPhone: '919800000009' }, // no id → resolved BY PHONE
      { action: 'SLOT', interviewId: 'confirm-it', fromPhone: '919800000009' }, // keyword fallback → by phone
    ];
    for (const dto of attacks) {
      const { controller, calls, targets } = make(ALLOW, interviews);
      await assert.rejects(
        () => controller.simulate(dto as any, { id: 'u1', role: 'SUPER_ADMIN' }),
        ForbiddenException,
        JSON.stringify(dto),
      );
      assert.deepEqual(calls, [], `handler must not run: ${JSON.stringify(dto)}`);
      assert.deepEqual(targets, []);
    }
  });
  it('simulate: a normal id is checked and passed through unchanged; actions that do nothing are not blocked', async () => {
    const { controller, calls, targets } = make(ALLOW, interviews);
    await controller.simulate({ action: 'CONFIRM', interviewId: 'LISTED' } as any, { id: 'u1', role: 'SUPER_ADMIN' });
    await controller.simulate({ action: 'SLOT', interviewId: 'LISTED', slotIso: '2026-12-20T05:30:00Z' } as any, { id: 'u1', role: 'SUPER_ADMIN' });
    assert.deepEqual(targets, ['LISTED', 'LISTED']);
    assert.equal(calls.length, 2);
    // SLOT without an iso and an id without a keyword is an UNKNOWN payload: the handler acts on nothing.
    await controller.simulate({ action: 'SLOT', interviewId: 'plain' } as any, { id: 'u1', role: 'SUPER_ADMIN' });
    assert.equal(targets.at(-1), 'none');
  });
  it('simulate with the allow-list unset: payload shapes are not inspected (unchanged)', async () => {
    const { controller, calls, lookups } = make({}, interviews);
    await controller.simulate({ action: 'CONFIRM', interviewId: '' } as any, { id: 'u1' });
    assert.deepEqual(calls, ['simulate']);
    assert.deepEqual(lookups, []);
  });
  it('the lookup failing is an error, never an implicit allow', async () => {
    const { controller, calls } = make(ALLOW, interviews);
    (controller as any).prisma.employerInterview.findUnique = async () => {
      throw new Error('db down');
    };
    await assert.rejects(() => controller.resend({ interviewId: 'LISTED' }, { id: 'u1' }), /db down/);
    assert.deepEqual(calls, []);
  });
});

describe('admin WhatsApp controller — simulate-webhook gating', () => {
  const sim = (c: WhatsAppAdminController, role?: string) =>
    c.simulate({ action: 'CONFIRM', interviewId: 'IV1' } as any, { id: 'u1', role });

  it('outside production it stays available to the normal admin roles', async () => {
    for (const NODE_ENV of [undefined, 'development', 'test']) {
      const { controller, calls } = make({ NODE_ENV });
      await sim(controller, 'PLATFORM_OPERATOR');
      assert.deepEqual(calls, ['simulate'], String(NODE_ENV));
    }
  });
  it('production, flag unset or not exactly "true": 404, nothing executed, nothing audited', async () => {
    for (const flag of [undefined, '', 'false', '1', 'TRUE', 'yes']) {
      const { controller, calls, audits } = make({ NODE_ENV: 'production', WHATSAPP_ENABLE_SIMULATE_WEBHOOK: flag });
      await assert.rejects(() => sim(controller, 'SUPER_ADMIN'), NotFoundException, String(flag));
      assert.deepEqual(calls, []);
      assert.deepEqual(audits, []);
    }
  });
  it('production + flag: SUPER_ADMIN only', async () => {
    const env = { NODE_ENV: 'production', WHATSAPP_ENABLE_SIMULATE_WEBHOOK: 'true' };
    for (const role of ['PLATFORM_ADMIN', 'PLATFORM_OPERATOR', undefined]) {
      const { controller, calls } = make(env);
      await assert.rejects(() => sim(controller, role), ForbiddenException, String(role));
      assert.deepEqual(calls, []);
    }
    const { controller, calls, audits } = make(env);
    await sim(controller, 'SUPER_ADMIN');
    assert.deepEqual(calls, ['simulate']);
    assert.deepEqual(audits.map((a) => a.action), ['WHATSAPP_SIMULATE_WEBHOOK']);
  });
  it('the flag changes nothing outside production', async () => {
    const { controller, calls } = make({ NODE_ENV: 'development', WHATSAPP_ENABLE_SIMULATE_WEBHOOK: 'true' });
    await sim(controller, 'PLATFORM_ADMIN');
    assert.deepEqual(calls, ['simulate']);
  });
  it('the allow-list still applies when simulate is enabled in production', async () => {
    const { controller, calls } = make(
      { NODE_ENV: 'production', WHATSAPP_ENABLE_SIMULATE_WEBHOOK: 'true', WHATSAPP_TEST_ALLOWED_RECIPIENTS: '+919800000001' },
      { IV1: { whatsappOptIn: true, whatsappNumber: '+919800000009' } },
    );
    await assert.rejects(() => sim(controller, 'SUPER_ADMIN'), ForbiddenException);
    assert.deepEqual(calls, []);
  });
});

describe('admin WhatsApp controller — audit trail', () => {
  it('records who sent what, with a masked recipient and no message body', async () => {
    const { controller, audits } = make();
    await controller.sendTest({ to: '+919800000099', body: 'secret body text' } as any, { id: 'admin-1' });
    await controller.sendInvitation(
      { to: '+919800000099', candidateName: 'Asha', jobTitle: 'Eng', interviewDate: '2026-12-20', interviewTime: '11:00 AM', interviewId: 'IV1' } as any,
      { id: 'admin-1' },
    );
    await controller.simulate({ action: 'CONFIRM', interviewId: 'IV1' } as any, { id: 'admin-2' });
    await controller.reminder({ interviewId: 'IV1', kind: '2h' } as any, { id: 'admin-2' });
    await controller.resend({ interviewId: 'IV1' }, { id: 'admin-2' });
    assert.deepEqual(audits.map((a) => [a.userId, a.action]), [
      ['admin-1', 'WHATSAPP_TEST_SEND'],
      ['admin-1', 'WHATSAPP_TEST_INVITATION'],
      ['admin-2', 'WHATSAPP_SIMULATE_WEBHOOK'],
      ['admin-2', 'WHATSAPP_TEST_REMINDER'],
      ['admin-2', 'WHATSAPP_RESEND_INVITE'],
    ]);
    const text = JSON.stringify(audits);
    assert.ok(!text.includes('9800000099'), 'full number must not be stored');
    assert.ok(!text.includes('secret body text'), 'message body must not be stored');
    assert.match(audits[0].newValue, /\*\*\*99/);
  });
  it('an audit-write failure does not turn a completed send into an error', async () => {
    const { controller } = make();
    (controller as any).prisma.auditLog.create = async () => {
      throw new Error('db down');
    };
    const res = await controller.sendTest({ to: '+919800000099' } as any, { id: 'a' });
    assert.equal(res.ok, true);
  });
});
