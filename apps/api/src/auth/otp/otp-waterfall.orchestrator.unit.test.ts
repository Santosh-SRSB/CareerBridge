/**
 * Waterfall delivery orchestration with mocked email / WhatsApp (no live sends).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EmailService } from '../email.service';
import { OtpWaterfallOrchestrator } from './otp-waterfall.orchestrator';

function harness(opts: {
  canEmail?: boolean;
  emailFails?: number;
  emailTimeoutOnAttempt?: number;
  emailService?: EmailService;
  waConfigured?: boolean;
  waFails?: number;
  waUnknown?: boolean;
} = {}) {
  const attempts: Array<Record<string, unknown>> = [];
  let emailCalls = 0;
  let waCalls = 0;
  const challengeUpdates: Array<Record<string, unknown>> = [];

  const prisma: any = {
    otpDeliveryAttempt: {
      findUnique: async ({ where }: { where: { idempotencyKey: string } }) =>
        attempts.find((a) => a.idempotencyKey === where.idempotencyKey) || null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (attempts.some((a) => a.idempotencyKey === data.idempotencyKey)) {
          throw new Error('unique_violation');
        }
        attempts.push({ ...data });
        return data;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { idempotencyKey: string; status?: string };
        data: Record<string, unknown>;
      }) => {
        const row = attempts.find(
          (a) =>
            a.idempotencyKey === where.idempotencyKey &&
            (where.status == null || a.status === where.status),
        );
        if (row) Object.assign(row, data);
        return { count: row ? 1 : 0 };
      },
    },
    otpRequest: {
      update: async ({ data }: { data: Record<string, unknown> }) => {
        challengeUpdates.push(data);
        return data;
      },
    },
  };

  const config = {
    get: (key: string) => {
      if (key === 'AUTH_OTP_WATERFALL_ENABLED') return 'true';
      if (key === 'AUTH_OTP_DELIVERY_ATTEMPTS_PER_CHANNEL') return '4';
      return undefined;
    },
  };

  const email = {
    sendOtp: async () => {
      emailCalls += 1;
      if (opts.emailTimeoutOnAttempt && emailCalls === opts.emailTimeoutOnAttempt) {
        throw new Error('SMTP timeout ETIMEDOUT');
      }
      if (emailCalls <= (opts.emailFails || 0)) {
        throw new Error('SMTP send failed');
      }
    },
  };

  const smtpQuota = {
    canInitiateOtpEmail: async () => opts.canEmail !== false,
  };

  const whatsappAuth = {
    isConfigured: () => opts.waConfigured !== false,
    sendAuthenticationOtp: async () => {
      waCalls += 1;
      if (opts.waUnknown) {
        return { ok: false as const, errorCode: 'WHATSAPP_GRAPH_UNKNOWN', detail: ':fetch failed' };
      }
      if (waCalls <= (opts.waFails || 0)) {
        return { ok: false as const, errorCode: 'WHATSAPP_GRAPH_ERROR', detail: 'failed' };
      }
      return { ok: true as const, messageId: `wamid.${waCalls}`, recordId: 'rec' };
    },
  };

  const orch = new OtpWaterfallOrchestrator(
    prisma,
    config as any,
    opts.emailService ?? (email as any),
    smtpQuota as any,
    whatsappAuth as any,
  );

  return {
    orch,
    attempts,
    challengeUpdates,
    emailCallCount: () => emailCalls,
    waCallCount: () => waCalls,
  };
}

const challenge = {
  id: 'chal-1',
  phone: '+919800000001',
  email: 'asha@example.test',
  purpose: 'REGISTER',
};

describe('OtpWaterfallOrchestrator', () => {
  it('delivers via email on first success', async () => {
    const h = harness();
    const result = await h.orch.deliver({
      challenge,
      otpCode: '123456',
      expiresIn: 300,
      allowFirebaseFallback: true,
    });
    assert.equal(result.deliveryChannel, 'EMAIL');
    assert.equal(result.deliveryStatus, 'INITIATED');
    assert.equal(h.emailCallCount(), 1);
    assert.equal(h.waCallCount(), 0);
    assert.equal(result.firebaseRequired, false);
  });

  it('falls back to WhatsApp after four email failures', async () => {
    const h = harness({ emailFails: 4 });
    const result = await h.orch.deliver({
      challenge,
      otpCode: '123456',
      expiresIn: 300,
      allowFirebaseFallback: true,
    });
    assert.equal(h.emailCallCount(), 4);
    assert.equal(h.waCallCount(), 1);
    assert.equal(result.deliveryChannel, 'WHATSAPP');
    assert.equal(result.deliveryStatus, 'INITIATED');
  });

  it('skips email at quota soft-stop and starts with WhatsApp', async () => {
    const h = harness({ canEmail: false });
    const result = await h.orch.deliver({
      challenge,
      otpCode: '123456',
      expiresIn: 300,
      allowFirebaseFallback: true,
    });
    assert.equal(h.emailCallCount(), 0);
    assert.equal(h.waCallCount(), 1);
    assert.equal(result.deliveryChannel, 'WHATSAPP');
  });

  it('signals Firebase after WhatsApp exhaustion for registration', async () => {
    const { orch } = harness({ canEmail: false, waFails: 4 });
    const result = await orch.deliver({
      challenge,
      otpCode: '123456',
      expiresIn: 300,
      allowFirebaseFallback: true,
    });
    assert.equal(result.deliveryChannel, 'FIREBASE');
    assert.equal(result.deliveryStatus, 'FALLBACK');
    assert.equal(result.firebaseRequired, true);
  });

  it('password reset stops after WhatsApp failure without Firebase', async () => {
    const { orch } = harness({ canEmail: false, waFails: 4 });
    const result = await orch.deliver({
      challenge: { ...challenge, purpose: 'RESET_PASSWORD' },
      otpCode: '123456',
      expiresIn: 300,
      allowFirebaseFallback: false,
    });
    assert.equal(result.deliveryStatus, 'FAILED');
    assert.notEqual(result.deliveryChannel, 'FIREBASE');
    assert.equal(result.firebaseRequired ?? false, false);
  });

  it('stops waterfall on ambiguous SMTP timeout (does not fan-out)', async () => {
    const h = harness({ emailTimeoutOnAttempt: 1 });
    const result = await h.orch.deliver({
      challenge,
      otpCode: '123456',
      expiresIn: 300,
      allowFirebaseFallback: true,
    });
    assert.equal(result.deliveryStatus, 'UNKNOWN');
    assert.equal(result.deliveryChannel, 'EMAIL');
    assert.equal(h.waCallCount(), 0);
  });

  it('detects an SMTP timeout wrapped by the real EmailService', async () => {
    const env: Record<string, string> = { SMTP_USER: 'mailer@example.test', SMTP_PASS: 'x' };
    const emailService = new EmailService({ get: (key: string) => env[key] } as any);
    let sends = 0;
    (emailService as any).createTransport = () => ({
      sendMail: async () => {
        sends += 1;
        throw Object.assign(new Error('Timeout'), { code: 'ETIMEDOUT' });
      },
    });
    const h = harness({ emailService });
    const result = await h.orch.deliver({
      challenge,
      otpCode: '123456',
      expiresIn: 300,
      allowFirebaseFallback: true,
    });
    assert.equal(sends, 1);
    assert.equal(result.deliveryStatus, 'UNKNOWN');
    assert.equal(h.waCallCount(), 0);
  });

  it('stops waterfall on an ambiguous WhatsApp network failure', async () => {
    const h = harness({ canEmail: false, waUnknown: true });
    const result = await h.orch.deliver({
      challenge,
      otpCode: '123456',
      expiresIn: 300,
      allowFirebaseFallback: true,
    });
    assert.equal(result.deliveryChannel, 'WHATSAPP');
    assert.equal(result.deliveryStatus, 'UNKNOWN');
    assert.equal(h.waCallCount(), 1);
  });

  it('duplicate idempotency key does not create a second SENT attempt', async () => {
    const h = harness();
    await h.orch.deliver({
      challenge,
      otpCode: '123456',
      expiresIn: 300,
      allowFirebaseFallback: true,
    });
    await h.orch.deliver({
      challenge,
      otpCode: '123456',
      expiresIn: 300,
      allowFirebaseFallback: true,
    });
    const sent = h.attempts.filter((a) => a.status === 'SENT' && a.channel === 'EMAIL');
    assert.equal(sent.length, 1);
    assert.equal(h.emailCallCount(), 1);
  });

  it('RESERVED attempt is never re-sent (interrupted before provider confirm)', async () => {
    const h = harness();
    h.attempts.push({
      idempotencyKey: 'chal-1:EMAIL:1',
      channel: 'EMAIL',
      attemptNo: 1,
      status: 'RESERVED',
    });
    const result = await h.orch.deliver({
      challenge,
      otpCode: '123456',
      expiresIn: 300,
      allowFirebaseFallback: true,
    });
    assert.equal(result.deliveryStatus, 'UNKNOWN');
    assert.equal(h.emailCallCount(), 0);
    assert.equal(h.waCallCount(), 0);
    assert.equal(h.attempts.find((a) => a.idempotencyKey === 'chal-1:EMAIL:1')!.status, 'UNKNOWN');
  });

  it('UNKNOWN WhatsApp attempt does not re-invoke Graph', async () => {
    const h = harness({ canEmail: false });
    h.attempts.push({
      idempotencyKey: 'chal-1:WHATSAPP:1',
      channel: 'WHATSAPP',
      attemptNo: 1,
      status: 'UNKNOWN',
    });
    const result = await h.orch.deliver({
      challenge,
      otpCode: '123456',
      expiresIn: 300,
      allowFirebaseFallback: true,
    });
    assert.equal(result.deliveryStatus, 'UNKNOWN');
    assert.equal(h.waCallCount(), 0);
  });
});
