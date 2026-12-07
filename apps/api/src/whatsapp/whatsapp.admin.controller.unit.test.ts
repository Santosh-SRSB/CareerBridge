/**
 * Admin WhatsApp endpoints: roles, validation, throttling, recipient allow-list, audit trail.
 * No network, no database, no WhatsApp message is sent.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ForbiddenException } from '@nestjs/common';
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

function make(env: Row = {}) {
  const audits: Row[] = [];
  const sends: Row[] = [];
  const controller = new WhatsAppAdminController(
    {
      sendText: async (i: Row) => (sends.push(i), { ok: true, messageId: 'w', outcome: 'accepted' }),
      sendInterviewInvitation: async (i: Row) => (sends.push(i), { ok: true, messageId: 'w', outcome: 'accepted' }),
      events: { push: () => undefined, list: () => [], clear: () => undefined },
    } as any,
    {
      simulateButton: async () => ({ handled: true }),
      sendReminderNow: async () => ({ ok: true }),
    } as any,
    { sendInvitationNow: async () => ({ ok: true }) } as any,
    { auditLog: { create: async ({ data }: Row) => audits.push(data) } } as any,
    { get: (k: string) => env[k] } as any,
  );
  return { controller, audits, sends };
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
