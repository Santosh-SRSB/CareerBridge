/**
 * HTTP-level proof that the @Throttle decorators on the WhatsApp admin routes are ACTIVE: a real Nest
 * HTTP server on 127.0.0.1 (ephemeral port), the real ThrottlerGuard as APP_GUARD, the real controller
 * and validation pipe. Everything behind the controller is a stub: no database, no network beyond
 * loopback, no WhatsApp message.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ValidationPipe, Module, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { PrismaService } from '../prisma/prisma.service';
import { InterviewWhatsAppService } from './interview-whatsapp.service';
import { WhatsAppAdminController } from './whatsapp.admin.controller';
import { WhatsAppService } from './whatsapp.service';
import { WhatsAppWebhookService } from './whatsapp.webhook.service';

const sent: string[] = [];
const stubs = [
  {
    provide: WhatsAppService,
    useValue: {
      sendText: async () => (sent.push('text'), { ok: true, outcome: 'accepted' }),
      sendInterviewInvitation: async () => (sent.push('invitation'), { ok: true, outcome: 'accepted' }),
      getConnectionStatus: () => ({ configured: false }),
      events: { push: () => undefined, list: () => [], clear: () => undefined },
    },
  },
  {
    provide: WhatsAppWebhookService,
    useValue: {
      simulateButton: async () => (sent.push('simulate'), { handled: true }),
      sendReminderNow: async () => (sent.push('reminder'), { ok: true }),
      resolveNotifyPhone: () => null,
    },
  },
  { provide: InterviewWhatsAppService, useValue: { sendInvitationNow: async () => (sent.push('resend'), { ok: true }) } },
  { provide: PrismaService, useValue: { auditLog: { create: async () => ({}) } } },
  { provide: ConfigService, useValue: { get: () => undefined } },
];

@Module({
  // A generous global limit, like the app's: only the route-level @Throttle can trip in this test.
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }])],
  controllers: [WhatsAppAdminController],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }, ...stubs],
})
class ThrottleTestModule {}

const LIMIT = 20;
const ROUTES: Array<[string, Record<string, unknown>]> = [
  ['test/send', { to: '+919800000099' }],
  ['test/invitation', { candidateName: 'Asha', to: '+919800000099', jobTitle: 'Engineer', interviewDate: '2026-12-20', interviewTime: '11:00 AM' }],
  ['test/simulate-webhook', { action: 'CONFIRM', interviewId: 'IV1' }],
  ['test/reminder', { interviewId: 'IV1', kind: '2h' }],
  ['test/resend-invite', { interviewId: 'IV1' }],
];

describe('WhatsApp admin routes — @Throttle is active over HTTP', () => {
  let app: INestApplication;
  let base = '';
  const post = (route: string, body: unknown) =>
    fetch(`${base}/admin/integrations/whatsapp/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  before(async () => {
    app = await NestFactory.create(ThrottleTestModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
    // Stand-in for the JWT guard: an authenticated super admin (the RolesGuard reads request.user).
    app.use((req: any, _res: unknown, next: () => void) => {
      req.user = { id: 'admin-1', role: 'SUPER_ADMIN' };
      next();
    });
    await app.listen(0, '127.0.0.1');
    base = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('localhost', '127.0.0.1');
  });
  after(async () => {
    await app?.close();
  });

  for (const [route, body] of ROUTES) {
    it(`${route}: ${LIMIT} requests per minute pass, the next is 429 and reaches nothing`, async () => {
      const sentBefore = sent.length;
      for (let i = 1; i <= LIMIT; i += 1) {
        const res = await post(route, body);
        assert.ok(res.status < 300, `request ${i} → ${res.status}`);
        await res.text();
      }
      const afterLimit = sent.length;
      assert.equal(afterLimit - sentBefore, LIMIT, 'each allowed request executed once');
      const blocked = await post(route, body);
      assert.equal(blocked.status, 429);
      await blocked.text();
      assert.equal(sent.length, afterLimit, 'the throttled request never reached the service');
    });
  }

  it('the counters are per route, and read-only routes keep the generous global limit', async () => {
    // Every send route above is now exhausted; a read-only route is unaffected.
    for (let i = 0; i < 25; i += 1) {
      const res = await fetch(`${base}/admin/integrations/whatsapp/status`);
      assert.equal(res.status, 200, `status #${i + 1}`);
      await res.text();
    }
  });
});
