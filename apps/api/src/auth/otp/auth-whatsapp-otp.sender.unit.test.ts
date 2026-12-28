import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AuthWhatsAppOtpSender } from './auth-whatsapp-otp.sender';

const COMPONENTS = JSON.stringify([
  { type: 'body', parameters: [{ type: 'text', text: '{{otp}}' }] },
]);

describe('AuthWhatsAppOtpSender', () => {
  it('reports unconfigured when template name is missing', () => {
    const sender = new AuthWhatsAppOtpSender(
      {} as any,
      {
        get: (key: string) => {
          if (key === 'WHATSAPP_ACCESS_TOKEN') return 'token';
          if (key === 'WHATSAPP_PHONE_NUMBER_ID') return '123';
          if (key === 'WHATSAPP_TEMPLATE_AUTH_OTP_COMPONENTS_JSON') return COMPONENTS;
          return '';
        },
      } as any,
    );
    assert.equal(sender.isConfigured(), false);
  });

  it('reports unconfigured when component JSON is missing (no invented template shape)', () => {
    const sender = new AuthWhatsAppOtpSender(
      {} as any,
      {
        get: (key: string) => {
          const map: Record<string, string> = {
            WHATSAPP_ACCESS_TOKEN: 'token',
            WHATSAPP_PHONE_NUMBER_ID: '123',
            WHATSAPP_TEMPLATE_AUTH_OTP: 'cb_auth_otp',
          };
          return map[key] || '';
        },
      } as any,
    );
    assert.equal(sender.isConfigured(), false);
  });

  it('returns structured failure without calling Graph when unconfigured', async () => {
    const created: unknown[] = [];
    const sender = new AuthWhatsAppOtpSender(
      {
        whatsAppMessage: {
          create: async (args: unknown) => {
            created.push(args);
            return { id: 'x' };
          },
        },
      } as any,
      { get: () => '' } as any,
    );
    const result = await sender.sendAuthenticationOtp({
      to: '+919800000001',
      otp: '482913',
      challengeId: 'c1',
      attemptNo: 1,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.errorCode, 'WHATSAPP_AUTH_TEMPLATE_UNCONFIGURED');
    assert.equal(created.length, 0);
  });

  it('redacts OTP digits in stored WhatsApp payload', async () => {
    let storedPayload = '';
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ messages: [{ id: 'wamid.test' }] }),
      }) as Response) as typeof fetch;

    try {
      const sender = new AuthWhatsAppOtpSender(
        {
          whatsAppMessage: {
            create: async ({ data }: { data: { payloadJson: string } }) => {
              storedPayload = data.payloadJson;
              return { id: 'rec-1' };
            },
            update: async () => ({}),
          },
        } as any,
        {
          get: (key: string) => {
            const map: Record<string, string> = {
              WHATSAPP_ACCESS_TOKEN: 'token',
              WHATSAPP_PHONE_NUMBER_ID: 'pnid',
              WHATSAPP_TEMPLATE_AUTH_OTP: 'cb_auth_otp',
              WHATSAPP_TEMPLATE_AUTH_OTP_COMPONENTS_JSON: COMPONENTS,
              WHATSAPP_API_VERSION: 'v21.0',
              WHATSAPP_TEMPLATE_LANGUAGE: 'en',
            };
            return map[key];
          },
        } as any,
      );
      const result = await sender.sendAuthenticationOtp({
        to: '+919800000001',
        otp: '482913',
        challengeId: 'c1',
        attemptNo: 1,
      });
      assert.equal(result.ok, true);
      assert.match(storedPayload, /\[redacted-otp\]/);
      assert.equal(storedPayload.includes('482913'), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  const outcomes: Array<{ name: string; fetch: () => Promise<unknown>; code: string }> = [
    { name: 'network drop', fetch: async () => { throw new TypeError('fetch failed'); }, code: 'WHATSAPP_GRAPH_UNKNOWN' },
    { name: 'timeout', fetch: async () => { throw new DOMException('aborted', 'TimeoutError'); }, code: 'WHATSAPP_GRAPH_UNKNOWN' },
    { name: 'server error', fetch: async () => ({ ok: false, status: 502, json: async () => ({}) }), code: 'WHATSAPP_GRAPH_UNKNOWN' },
    {
      name: 'DNS failure',
      fetch: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); },
      code: 'WHATSAPP_GRAPH_ERROR',
    },
    { name: 'rejection', fetch: async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 131026 } }) }), code: 'WHATSAPP_GRAPH_ERROR' },
  ];
  for (const outcome of outcomes) {
    it(`classifies ${outcome.name} as ${outcome.code}`, async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = outcome.fetch as unknown as typeof fetch;
      try {
        const map: Record<string, string> = {
          WHATSAPP_ACCESS_TOKEN: 'token',
          WHATSAPP_PHONE_NUMBER_ID: 'pnid',
          WHATSAPP_TEMPLATE_AUTH_OTP: 'cb_auth_otp',
          WHATSAPP_TEMPLATE_AUTH_OTP_COMPONENTS_JSON: COMPONENTS,
        };
        const sender = new AuthWhatsAppOtpSender(
          { whatsAppMessage: { create: async () => ({ id: 'rec-1' }), update: async () => ({}) } } as any,
          { get: (key: string, fallback?: string) => map[key] ?? fallback } as any,
        );
        const result = await sender.sendAuthenticationOtp({ to: '+919800000001', otp: '482913', challengeId: 'c1', attemptNo: 1 });
        assert.equal(result.ok, false);
        if (!result.ok) assert.equal(result.errorCode, outcome.code);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }
});
