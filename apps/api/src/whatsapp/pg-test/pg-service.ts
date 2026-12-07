/**
 * A real WhatsAppService on a real PrismaClient (own connection pool) with ONLY the call to Meta
 * replaced: every would-be request is recorded in `test_meta_calls` so concurrent callers — even in
 * separate OS processes — can be counted from the database. No network call to Meta is ever made.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../../prisma/client';
import { WhatsAppService } from '../whatsapp.service';

export type MetaReply = 'ok' | 'refused' | 'timeout' | 'server_error';

export type ServiceOptions = {
  /** What the (fake) Meta endpoint answers. May depend on the 0-based number of calls so far in this service. */
  meta?: MetaReply | ((callIndex: number) => MetaReply);
  /** How long the fake Meta takes to answer; keeps the race window wide open. */
  metaDelayMs?: number;
  /** Make the n-th `update` of a message row throw (simulates losing the database right after Meta answered). */
  failUpdateOnce?: boolean;
  env?: Record<string, string>;
};

export function makeServiceOn(url: string, options: ServiceOptions = {}) {
  const client = new PrismaClient({ datasourceUrl: url });
  let updateFailed = false;
  // Thin delegate so a single failure can be injected without touching the real client.
  const message = client.whatsAppMessage;
  const prisma = {
    whatsAppMessage: {
      findFirst: (args: unknown) => (message as any).findFirst(args),
      findUnique: (args: unknown) => (message as any).findUnique(args),
      create: (args: unknown) => (message as any).create(args),
      updateMany: (args: unknown) => (message as any).updateMany(args),
      update: async (args: unknown) => {
        if (options.failUpdateOnce && !updateFailed) {
          updateFailed = true;
          throw new Error('simulated: database lost after Meta answered');
        }
        return (message as any).update(args);
      },
    },
  };
  const env: Record<string, string> = {
    WHATSAPP_PHONE_NUMBER_ID: '1',
    WHATSAPP_DISPLAY_PHONE: '+919800000099',
    WHATSAPP_VERIFY_TEMPLATE_URLS: 'false',
    ...options.env,
  };
  const service = new WhatsAppService(
    { get: (key: string, fallback?: unknown) => env[key] ?? fallback } as any,
    prisma as any,
  );
  let calls = 0;
  (service as any).graphPost = async (_path: string, payload: Record<string, unknown>) => {
    const index = calls;
    calls += 1;
    await client.$executeRaw`INSERT INTO test_meta_calls (payload) VALUES (${JSON.stringify(payload)}::jsonb)`;
    if (options.metaDelayMs) await new Promise((resolve) => setTimeout(resolve, options.metaDelayMs));
    const reply = typeof options.meta === 'function' ? options.meta(index) : options.meta ?? 'ok';
    switch (reply) {
      case 'refused':
        return { ok: false, status: 400, data: { error: { code: 132001, message: 'template does not exist' } } };
      case 'timeout':
        return { ok: false, ambiguous: true, data: { error: { message: 'fetch failed' } } };
      case 'server_error':
        return { ok: false, status: 503, ambiguous: true, data: { error: { code: 2, message: 'service unavailable' } } };
      default:
        return { ok: true, status: 200, data: { messages: [{ id: `wamid.${randomUUID()}` }] } };
    }
  };
  return { service, client, close: () => client.$disconnect() };
}

export const WHEN = new Date('2026-12-15T05:30:00.000Z');

export function confirmationInput(interviewId: string, overrides: Record<string, unknown> = {}) {
  return {
    to: '+919800000001',
    candidateName: 'Asha',
    scheduledAt: WHEN,
    interviewId,
    meetingUrl: 'https://meet.google.com/abc',
    ...overrides,
  } as Parameters<WhatsAppService['sendInterviewConfirmation']>[0];
}
