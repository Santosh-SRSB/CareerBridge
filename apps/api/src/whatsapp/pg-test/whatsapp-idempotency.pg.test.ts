/**
 * WhatsApp outbound idempotency and delivery-status lifecycle against REAL PostgreSQL.
 *
 * What is real: PostgreSQL (throwaway cluster, see pg-harness.ts), the Prisma client, the unique
 * index on whatsapp_messages.idempotency_key, WhatsAppService itself.
 * What is faked: only the HTTP call to Meta (recorded in test_meta_calls). No message is ever sent.
 *
 * Run: npm run test:whatsapp-pg   (skips, with the reason, when PostgreSQL tooling is not installed)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { PrismaClient } from '../../prisma/client';
import { CONFIRMED_HOLD_MS, UNCONFIRMED_HOLD_MS } from '../whatsapp-idempotency.util';
import { deriveDeliveryState } from '../whatsapp-delivery.util';
import { startIsolatedPg, type PgHandle } from './pg-harness';
import { confirmationInput, makeServiceOn, WHEN, type ServiceOptions } from './pg-service';

let pg: PgHandle | null = null;
let skipReason: string | null = null;
let admin: PrismaClient;
const opened: Array<{ close: () => Promise<void> }> = [];

function svc(options: ServiceOptions = {}) {
  const made = makeServiceOn(pg!.url, options);
  opened.push(made);
  return made.service;
}

const metaCalls = async () => Number((await admin.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM test_meta_calls`)[0].n);
const outboundRows = (interviewId: string) =>
  admin.whatsAppMessage.findMany({ where: { interviewId, direction: 'OUTBOUND' }, orderBy: { createdAt: 'asc' } });
async function reset() {
  await admin.$executeRawUnsafe('TRUNCATE test_meta_calls');
  await admin.$executeRawUnsafe('DELETE FROM whatsapp_messages');
}
const age = (interviewId: string, ms: number) =>
  admin.$executeRaw`UPDATE whatsapp_messages SET created_at = created_at - (${ms}::float8 * interval '1 millisecond') WHERE interview_id = ${interviewId}`;
const outcomes = (results: Array<{ ok: boolean; outcome?: string }>) =>
  results.reduce<Record<string, number>>((acc, r) => ({ ...acc, [String(r.outcome)]: (acc[String(r.outcome)] ?? 0) + 1 }), {});

before(async () => {
  try {
    pg = await startIsolatedPg();
  } catch (err) {
    skipReason = `could not start isolated PostgreSQL: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (!pg && !skipReason) skipReason = 'PostgreSQL tooling (initdb/postgres/psql) not found; set PG_BIN or WA_PG_URL';
  // CI sets WA_PG_REQUIRED=1: a missing database must FAIL the job, never silently skip these tests.
  if (skipReason && process.env.WA_PG_REQUIRED === '1') throw new Error(`WA_PG_REQUIRED=1 but: ${skipReason}`);
  if (pg) admin = new PrismaClient({ datasourceUrl: pg.url });
});

beforeEach(async () => {
  if (pg) await reset();
});

afterEach(async () => {
  // Release every test's connections so a small max_connections (CI service container) is enough.
  while (opened.length) await opened.pop()!.close().catch(() => undefined);
});

after(async () => {
  for (const made of opened) await made.close().catch(() => undefined);
  if (admin) await admin.$disconnect();
  if (pg) await pg.stop();
});

const guarded = (name: string, fn: () => Promise<void>) =>
  it(name, async (t) => {
    if (skipReason) return t.skip(skipReason);
    await fn();
  });

describe('P0 — atomic idempotency enforced by PostgreSQL', () => {
  guarded('schema: unique index exists; NULL keys never conflict', async () => {
    const idx = await admin.$queryRaw<Array<{ indexdef: string }>>`
      SELECT indexdef FROM pg_indexes WHERE tablename = 'whatsapp_messages' AND indexname = 'whatsapp_messages_idempotency_key_key'`;
    assert.match(idx[0].indexdef, /CREATE UNIQUE INDEX/);
    const mk = (key: string | null) =>
      admin.whatsAppMessage.create({
        data: { toPhone: '919800000001', messageType: 't', direction: 'OUTBOUND', status: 'QUEUED', idempotencyKey: key },
      });
    await mk(null);
    await mk(null); // many rows without a key are fine
    await mk('same');
    await assert.rejects(() => mk('same'), (err: any) => err.code === 'P2002');
  });

  guarded('2 concurrent identical sends on separate connections: Meta is called once', async () => {
    const interviewId = randomUUID();
    const a = svc({ metaDelayMs: 200 });
    const b = svc({ metaDelayMs: 200 });
    const results = await Promise.all([
      a.sendInterviewConfirmation(confirmationInput(interviewId)),
      b.sendInterviewConfirmation(confirmationInput(interviewId)),
    ]);
    assert.equal(await metaCalls(), 1);
    assert.equal((await outboundRows(interviewId)).length, 1);
    assert.deepEqual(outcomes(results as any), { accepted: 1, duplicate: 1 });
  });

  guarded('24 concurrent identical sends over 6 independent clients: Meta is called once', async () => {
    const interviewId = randomUUID();
    const services = Array.from({ length: 6 }, () => svc({ metaDelayMs: 250 }));
    const results = await Promise.all(
      Array.from({ length: 24 }, (_, i) => services[i % services.length].sendInterviewConfirmation(confirmationInput(interviewId))),
    );
    assert.equal(await metaCalls(), 1);
    const rows = await outboundRows(interviewId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'SENT');
    const counts = outcomes(results as any);
    assert.equal(counts.accepted, 1);
    assert.equal(counts.duplicate, 23);
  });

  guarded('separate OS processes: 4 workers race for the same message, Meta is called once', async () => {
    const interviewId = randomUUID();
    const worker = path.join(__dirname, 'idempotency-worker.ts');
    type WorkerResult = { ok: boolean; outcome?: string; t0: number; t1: number };
    const children = Array.from({ length: 4 }, () =>
      spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', worker], {
        cwd: path.resolve(__dirname, '..', '..', '..'),
        env: { ...process.env, WA_WORKER_PG_URL: pg!.url, WA_WORKER_INTERVIEW: interviewId },
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );
    const waitFor = (child: (typeof children)[number], marker: string) =>
      new Promise<string>((resolve, reject) => {
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => {
          out += d;
          const line = out.split('\n').find((l) => l.startsWith(marker));
          if (line) resolve(line);
        });
        child.stderr.on('data', (d) => (err += d));
        child.on('exit', (code) => reject(new Error(`worker exited ${code} before ${marker}: ${err.slice(0, 500)}`)));
      });
    const readyLines = children.map((c) => waitFor(c, 'READY'));
    const resultLines = children.map((c) => waitFor(c, 'RESULT '));
    resultLines.forEach((p) => p.catch(() => undefined));
    try {
      await Promise.all(readyLines); // every process is up and connected
      for (const child of children) child.stdin.write('GO\n'); // release them together
      const results: WorkerResult[] = (await Promise.all(resultLines)).map((line) => JSON.parse(line.slice(7)));
      assert.equal(await metaCalls(), 1, JSON.stringify(results));
      assert.equal((await outboundRows(interviewId)).length, 1);
      assert.deepEqual(outcomes(results), { accepted: 1, duplicate: 3 });
      // Prove it was a genuine race: every process began its send before the winner's send finished.
      const winner = results.find((r) => r.outcome === 'accepted')!;
      for (const r of results) assert.ok(r.t0 < winner.t1, 'sends must overlap, otherwise this is not a concurrency test');
    } finally {
      for (const child of children) child.kill();
    }
  });

  guarded('different message types, interviews, candidates and reminder kinds are all sent', async () => {
    const interview = randomUUID();
    const s = svc();
    const base = { to: '+919800000001', candidateName: 'Asha', jobTitle: 'Engineer', scheduledAt: WHEN, interviewId: interview, meetingUrl: 'https://m/x' };
    const results = await Promise.all([
      s.sendInterviewConfirmation(confirmationInput(interview)),
      s.sendReminder({ ...base, kind: '24h' }),
      s.sendReminder({ ...base, kind: '2h' }),
      s.sendReminder({ ...base, kind: '15m' }),
      s.sendMeetingLink({ ...base, companyName: 'Acme' }),
      s.sendInterviewCancellation({ ...base, companyName: 'Acme' }),
      s.sendInterviewConfirmation(confirmationInput(randomUUID())), // another interview
      s.sendInterviewConfirmation(confirmationInput(interview, { to: '+919800000002' })), // another candidate
    ]);
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
    assert.equal(await metaCalls(), 8);
    const keys = (await admin.whatsAppMessage.findMany({ select: { idempotencyKey: true } })).map((r) => r.idempotencyKey);
    assert.equal(new Set(keys).size, 8);
  });

  guarded('a legitimate reschedule (new time) is a new message; the old one is not resent', async () => {
    const interviewId = randomUUID();
    const s = svc();
    assert.ok((await s.sendInterviewConfirmation(confirmationInput(interviewId))).ok);
    const later = confirmationInput(interviewId, { scheduledAt: new Date(WHEN.getTime() + 86_400_000) });
    assert.ok((await s.sendInterviewConfirmation(later)).ok);
    assert.equal(await metaCalls(), 2);
    const retry = await s.sendInterviewConfirmation(later);
    assert.equal((retry as any).outcome, 'duplicate');
    assert.equal(await metaCalls(), 2);
  });

  guarded('the same text may be sent again once the confirmed hold has passed', async () => {
    const interviewId = randomUUID();
    const s = svc();
    await s.sendInterviewConfirmation(confirmationInput(interviewId));
    await age(interviewId, CONFIRMED_HOLD_MS + 60_000);
    const again = await s.sendInterviewConfirmation(confirmationInput(interviewId));
    assert.equal((again as any).outcome, 'accepted');
    assert.equal(await metaCalls(), 2);
    assert.equal((await outboundRows(interviewId)).length, 2);
  });

  guarded('10 concurrent callers after the hold expired: the expired claim is retired once, Meta called once more', async () => {
    const interviewId = randomUUID();
    const s = svc();
    await s.sendInterviewConfirmation(confirmationInput(interviewId));
    await age(interviewId, CONFIRMED_HOLD_MS + 60_000);
    const services = Array.from({ length: 5 }, () => svc({ metaDelayMs: 200 }));
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => services[i % 5].sendInterviewConfirmation(confirmationInput(interviewId))),
    );
    assert.equal(await metaCalls(), 2, JSON.stringify(outcomes(results as any)));
    assert.equal(outcomes(results as any).accepted, 1);
  });

  guarded('database unavailable: fails CLOSED — nothing is sent, outcome "unavailable", no secrets logged', async () => {
    // Password assembled at runtime so no credential-shaped literal exists in the source (secret scanners).
    const fakePassword = ['not', 'a', 'real', 'pw'].join('-');
    const dead = new PrismaClient({ datasourceUrl: `postgresql://wa_test:${fakePassword}@127.0.0.1:1/nope?connect_timeout=2&pool_timeout=2` });
    const logs: string[] = [];
    const { WhatsAppService } = await import('../whatsapp.service');
    const service = new WhatsAppService(
      { get: (k: string, d?: unknown) => ({ WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_DISPLAY_PHONE: '+919800000099' } as any)[k] ?? d } as any,
      dead as any,
    );
    let metaHit = 0;
    (service as any).graphPost = async () => {
      metaHit += 1;
      return { ok: true, data: { messages: [{ id: 'x' }] } };
    };
    for (const level of ['error', 'warn', 'log'] as const) (service as any).logger[level] = (m: string) => logs.push(String(m));
    const res = await service.sendInterviewConfirmation(confirmationInput(randomUUID()));
    await dead.$disconnect();
    assert.equal(res.ok, false);
    assert.equal((res as any).outcome, 'unavailable');
    assert.equal(metaHit, 0);
    assert.ok(logs.some((l) => /duplicate protection unavailable/.test(l)));
    assert.ok(!logs.join('\n').includes(fakePassword) && !logs.join('\n').includes('919800000001'), 'no credentials / full numbers in logs');
  });

  guarded('unique conflict: an identical in-flight claim made elsewhere blocks the send (duplicate, not ok)', async () => {
    const interviewId = randomUUID();
    const s = svc();
    // Another instance claimed it and is still talking to Meta (row QUEUED, no wamid).
    const probe = svc({ meta: 'timeout' });
    await probe.sendInterviewConfirmation(confirmationInput(interviewId)); // leaves a QUEUED+ambiguous claim
    const res = await s.sendInterviewConfirmation(confirmationInput(interviewId));
    assert.equal(res.ok, false);
    assert.equal((res as any).outcome, 'duplicate');
    assert.equal(await metaCalls(), 1);
  });

  guarded('rollback: a claim in an aborted transaction never existed — a concurrent sender waits, then goes through', async () => {
    const interviewId = randomUUID();
    const s = svc();
    const keyOf = async () => {
      // Learn the real key by sending once from a scratch service, then wipe it.
      await svc().sendInterviewConfirmation(confirmationInput(interviewId));
      const key = (await outboundRows(interviewId))[0].idempotencyKey!;
      await reset();
      return key;
    };
    const key = await keyOf();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    let inserted!: () => void;
    const insertedP = new Promise<void>((resolve) => (inserted = resolve));
    const tx = admin
      .$transaction(
        async (trx) => {
          await trx.$executeRaw`INSERT INTO whatsapp_messages (id, to_phone, message_type, direction, status, idempotency_key, updated_at)
            VALUES (gen_random_uuid(), '919800000001', 'x', 'OUTBOUND', 'QUEUED', ${key}, now())`;
          inserted();
          await hold;
          throw new Error('abort'); // roll back
        },
        { timeout: 20_000 },
      )
      .catch(() => undefined);
    await insertedP;
    const pending = s.sendInterviewConfirmation(confirmationInput(interviewId)); // blocks on the uncommitted key
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(await metaCalls(), 0, 'cannot proceed while the other transaction is undecided');
    release();
    await tx;
    const res = await pending;
    assert.equal((res as any).outcome, 'accepted');
    assert.equal(await metaCalls(), 1);
    assert.equal((await outboundRows(interviewId)).length, 1);
  });

  guarded('rollback: a COMMITTED claim blocks the concurrent sender', async () => {
    const interviewId = randomUUID();
    await svc().sendInterviewConfirmation(confirmationInput(interviewId));
    const key = (await outboundRows(interviewId))[0].idempotencyKey!;
    await reset();
    await admin.$executeRaw`INSERT INTO whatsapp_messages (id, to_phone, message_type, direction, status, idempotency_key, whatsapp_message_id, updated_at)
      VALUES (gen_random_uuid(), '919800000001', 'x', 'OUTBOUND', 'SENT', ${key}, 'wamid.EXISTING', now())`;
    const res = await svc().sendInterviewConfirmation(confirmationInput(interviewId));
    assert.equal((res as any).outcome, 'duplicate');
    assert.equal(res.ok, true, 'Meta confirmed the earlier one');
    assert.equal((res as any).messageId, 'wamid.EXISTING');
    assert.equal(await metaCalls(), 0);
  });
});

describe('P0 — outcome classes', () => {
  guarded('timeout after submission: claim is KEPT, retry sends nothing, state is UNKNOWN', async () => {
    const interviewId = randomUUID();
    const s = svc({ meta: 'timeout' });
    const first = await s.sendInterviewConfirmation(confirmationInput(interviewId));
    assert.equal((first as any).outcome, 'ambiguous');
    const [row] = await outboundRows(interviewId);
    assert.equal(row.status, 'QUEUED');
    assert.ok(row.idempotencyKey, 'key must never be released on an uncertain outcome');
    assert.equal(deriveDeliveryState(row as any), 'UNKNOWN');
    const retry = await svc().sendInterviewConfirmation(confirmationInput(interviewId));
    assert.equal((retry as any).outcome, 'duplicate');
    assert.equal(retry.ok, false, 'unconfirmed is not reported as sent');
    assert.equal(await metaCalls(), 1);
  });

  guarded('5xx is treated as uncertain too', async () => {
    const interviewId = randomUUID();
    const first = await svc({ meta: 'server_error' }).sendInterviewConfirmation(confirmationInput(interviewId));
    assert.equal((first as any).outcome, 'ambiguous');
    assert.equal(((await outboundRows(interviewId))[0]).status, 'QUEUED');
  });

  guarded('definite rejection: FAILED, key released, a corrected retry is sent', async () => {
    const interviewId = randomUUID();
    const rejected = await svc({ meta: 'refused' }).sendInterviewConfirmation(confirmationInput(interviewId));
    assert.equal((rejected as any).outcome, 'rejected');
    let [row] = await outboundRows(interviewId);
    assert.equal(row.status, 'FAILED');
    assert.equal(row.idempotencyKey, null);
    assert.equal(deriveDeliveryState(row as any), 'FAILED');
    const retry = await svc().sendInterviewConfirmation(confirmationInput(interviewId));
    assert.equal((retry as any).outcome, 'accepted');
    assert.equal(await metaCalls(), 2);
    const rows = await outboundRows(interviewId);
    assert.deepEqual(rows.map((r) => r.status), ['FAILED', 'SENT']);
  });

  guarded('recovery from an uncertain outcome: only after the 24h hold, then exactly one resend', async () => {
    const interviewId = randomUUID();
    await svc({ meta: 'timeout' }).sendInterviewConfirmation(confirmationInput(interviewId));
    await age(interviewId, UNCONFIRMED_HOLD_MS - 3_600_000); // 23h old: still held
    assert.equal(((await svc().sendInterviewConfirmation(confirmationInput(interviewId))) as any).outcome, 'duplicate');
    await age(interviewId, 2 * 3_600_000); // now > 24h
    const services = [svc({ metaDelayMs: 150 }), svc({ metaDelayMs: 150 }), svc({ metaDelayMs: 150 })];
    const results = await Promise.all(services.map((s) => s.sendInterviewConfirmation(confirmationInput(interviewId))));
    assert.equal(outcomes(results as any).accepted, 1);
    assert.equal(await metaCalls(), 2);
  });

  guarded('Meta accepted but the status update failed: acceptance is reported, the claim blocks any retry', async () => {
    const interviewId = randomUUID();
    const first = await svc({ failUpdateOnce: true }).sendInterviewConfirmation(confirmationInput(interviewId));
    assert.equal(first.ok, true);
    assert.equal((first as any).outcome, 'accepted');
    const [row] = await outboundRows(interviewId);
    assert.equal(row.status, 'QUEUED', 'could not be recorded');
    const retry = await svc().sendInterviewConfirmation(confirmationInput(interviewId));
    assert.equal((retry as any).outcome, 'duplicate');
    assert.equal(await metaCalls(), 1);
  });

  guarded('a failed template send never triggers a fallback on an uncertain outcome', async () => {
    const interviewId = randomUUID();
    const inbound = new Date();
    await admin.whatsAppMessage.create({
      data: { fromPhone: '919800000001', toPhone: '919800000099', messageType: 'text', direction: 'INBOUND', status: 'RECEIVED', sentAt: inbound },
    });
    const res = await svc({ meta: 'timeout' }).sendInterviewConfirmation(confirmationInput(interviewId));
    assert.equal((res as any).outcome, 'ambiguous');
    assert.equal(await metaCalls(), 1, 'window open, still no second message');
  });
});

describe('P1 — delivery status lifecycle on PostgreSQL', () => {
  async function accepted() {
    const interviewId = randomUUID();
    const s = svc();
    const res = await s.sendInterviewConfirmation(confirmationInput(interviewId));
    return { s, interviewId, wamid: (res as any).messageId as string };
  }
  const stateOf = async (interviewId: string) => deriveDeliveryState((await outboundRows(interviewId))[0] as any);

  guarded('accepted is not delivered', async () => {
    const { interviewId } = await accepted();
    assert.equal(await stateOf(interviewId), 'ACCEPTED');
    assert.equal((await outboundRows(interviewId))[0].deliveredAt, null);
  });

  guarded('sent → delivered → read, each timestamped; duplicates change nothing', async () => {
    const { s, interviewId, wamid } = await accepted();
    assert.equal((await s.applyDeliveryStatus(wamid, 'delivered')).applied, true);
    assert.equal(await stateOf(interviewId), 'DELIVERED');
    assert.equal((await s.applyDeliveryStatus(wamid, 'delivered')).applied, false, 'duplicate callback');
    assert.equal((await s.applyDeliveryStatus(wamid, 'sent')).applied, false, 'older information');
    assert.equal(await stateOf(interviewId), 'DELIVERED');
    assert.equal((await s.applyDeliveryStatus(wamid, 'read')).applied, true);
    const [row] = await outboundRows(interviewId);
    assert.equal(row.status, 'READ');
    assert.ok(row.deliveredAt && row.readAt);
  });

  guarded('out of order: read before delivered implies delivered; late delivered/sent/failed are ignored', async () => {
    const { s, interviewId, wamid } = await accepted();
    assert.equal((await s.applyDeliveryStatus(wamid, 'read')).applied, true);
    assert.equal((await s.applyDeliveryStatus(wamid, 'delivered')).applied, false);
    assert.equal((await s.applyDeliveryStatus(wamid, 'failed')).applied, false, 'a failure never overwrites a read message');
    const [row] = await outboundRows(interviewId);
    assert.equal(row.status, 'READ');
    assert.ok(row.deliveredAt, 'implied by the read receipt');
  });

  guarded('failed stays failed against an older sent callback; a genuine delivered later still wins', async () => {
    const { s, interviewId, wamid } = await accepted();
    assert.equal((await s.applyDeliveryStatus(wamid, 'failed')).applied, true);
    assert.equal((await s.applyDeliveryStatus(wamid, 'sent')).applied, false);
    assert.equal(await stateOf(interviewId), 'FAILED');
    assert.equal((await s.applyDeliveryStatus(wamid, 'delivered')).applied, true);
    assert.equal(await stateOf(interviewId), 'DELIVERED');
  });

  guarded('unknown message ids and unsupported statuses are ignored; nothing is created', async () => {
    const { s } = await accepted();
    const before = await admin.whatsAppMessage.count();
    const unknown = await s.applyDeliveryStatus('wamid.DOES-NOT-EXIST', 'delivered');
    assert.deepEqual([unknown.matched, unknown.applied], [false, false]);
    assert.equal((await s.applyDeliveryStatus('wamid.DOES-NOT-EXIST', 'failed')).matched, false);
    assert.equal((await s.applyDeliveryStatus('wamid.x', 'deleted')).matched, false);
    assert.equal(await admin.whatsAppMessage.count(), before);
  });

  guarded('racing callbacks across connections always end at the highest status', async () => {
    const { interviewId, wamid } = await accepted();
    const services = Array.from({ length: 4 }, () => svc());
    for (let round = 0; round < 5; round += 1) {
      await admin.$executeRaw`UPDATE whatsapp_messages SET status = 'SENT', delivered_at = NULL, read_at = NULL WHERE interview_id = ${interviewId}`;
      const order = ['sent', 'delivered', 'read', 'failed', 'delivered', 'sent', 'read', 'failed'].sort(() => Math.random() - 0.5);
      await Promise.all(order.map((status, i) => services[i % 4].applyDeliveryStatus(wamid, status)));
      assert.equal((await outboundRows(interviewId))[0].status, 'READ', `round ${round}: ${order.join(',')}`);
    }
  });
});

describe('migration 20261207120000_whatsapp_message_idempotency_key', () => {
  const sqlFile = path.resolve(__dirname, '..', '..', '..', 'prisma', 'migrations', '20261207120000_whatsapp_message_idempotency_key', 'migration.sql');
  const statements = (text: string) =>
    text
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
  const run = async (list: string[]) => {
    for (const statement of list) await admin.$executeRawUnsafe(statement);
  };
  const hasColumn = async () =>
    (await admin.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM information_schema.columns WHERE table_name = 'whatsapp_messages' AND column_name = 'idempotency_key'`)[0].n === 1n;

  guarded('applies cleanly over existing rows, is re-runnable, and the documented rollback works', async () => {
    const migration = statements(readFileSync(sqlFile, 'utf8'));
    assert.equal(migration.length, 2);
    // State of production BEFORE this release: no column, no index, existing log rows.
    await run(['DROP INDEX IF EXISTS "whatsapp_messages_idempotency_key_key"', 'ALTER TABLE "whatsapp_messages" DROP COLUMN IF EXISTS "idempotency_key"']);
    assert.equal(await hasColumn(), false);
    await admin.$executeRaw`INSERT INTO whatsapp_messages (id, to_phone, message_type, direction, status, updated_at) VALUES ('legacy-1', '919800000001', 'interview_invitation', 'OUTBOUND', 'SENT', now())`;
    await admin.$executeRaw`INSERT INTO whatsapp_messages (id, to_phone, message_type, direction, status, updated_at) VALUES ('legacy-2', '919800000001', 'interview_invitation', 'OUTBOUND', 'SENT', now())`;

    await run(migration); // apply
    await run(migration); // re-run is a no-op (IF NOT EXISTS)
    assert.equal(await hasColumn(), true);
    const legacy = await admin.$queryRaw<Array<{ id: string; idempotency_key: string | null }>>`SELECT id, idempotency_key FROM whatsapp_messages ORDER BY id`;
    assert.deepEqual(legacy, [{ id: 'legacy-1', idempotency_key: null }, { id: 'legacy-2', idempotency_key: null }]);
    await admin.$executeRaw`UPDATE whatsapp_messages SET idempotency_key = 'k' WHERE id = 'legacy-1'`;
    await assert.rejects(() => admin.$executeRaw`UPDATE whatsapp_messages SET idempotency_key = 'k' WHERE id = 'legacy-2'`);

    // Documented rollback (header of migration.sql): data stays, column and index go.
    await admin.$executeRaw`UPDATE whatsapp_messages SET idempotency_key = NULL`;
    await run(['DROP INDEX IF EXISTS "whatsapp_messages_idempotency_key_key"', 'ALTER TABLE "whatsapp_messages" DROP COLUMN IF EXISTS "idempotency_key"']);
    assert.equal(await hasColumn(), false);
    assert.equal(Number((await admin.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM whatsapp_messages`)[0].n), 2);
    await run(migration); // leave the schema as the other tests expect it
    assert.equal(await hasColumn(), true);
  });

  guarded('migration NOT applied (new code on the old schema): nothing is ever sent', async () => {
    // Worst case for a failed/skipped migration, e.g. the DEV soft-continue path in docker-entrypoint.sh.
    const migration = statements(readFileSync(sqlFile, 'utf8'));
    await run(['DROP INDEX IF EXISTS "whatsapp_messages_idempotency_key_key"', 'ALTER TABLE "whatsapp_messages" DROP COLUMN IF EXISTS "idempotency_key"']);
    try {
      const s = svc();
      const keyed = await s.sendInterviewConfirmation(confirmationInput(randomUUID()));
      assert.equal(keyed.ok, false);
      assert.equal((keyed as any).outcome, 'unavailable');
      // Ad-hoc (non-keyed) sends fail on the same missing column before anything reaches Meta.
      await assert.rejects(() => s.sendText({ to: '+919800000001', body: 'x' }));
      assert.equal(await metaCalls(), 0, 'no request may reach Meta while the schema is missing the column');
    } finally {
      await run(migration);
    }
    assert.equal(await hasColumn(), true);
  });
});

