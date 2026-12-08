/**
 * Cloud Tasks entry (`whatsapp/tasks/run`): only an explicit `unavailable` outcome is retried (503),
 * within a bound; every other outcome — above all `ambiguous` — answers 200 and is never retried.
 * INVITE_FAILED is recorded only once retries are exhausted. No network, no database, no message sent.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ServiceUnavailableException } from '@nestjs/common';
import { InterviewWhatsAppService } from './interview-whatsapp.service';
import { TASK_MAX_UNAVAILABLE_RETRIES, WhatsAppController, taskRetryPending } from './whatsapp.controller';

type Row = Record<string, any>;
const SECRET = 'task-secret-for-tests';

const savedEnv = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});
function setEnv(values: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** The real InterviewWhatsAppService + controller; only the send itself (`outcome`) is scripted. */
function harness(send: Row) {
  const statusUpdates: string[] = [];
  const interview = {
    id: 'IV1',
    status: 'SCHEDULED',
    notes: null,
    scheduledAt: new Date('2026-12-20T05:30:00.000Z'),
    durationMin: 30,
    timezone: 'Asia/Kolkata',
    candidateId: 'C1',
    application: {
      candidate: { id: 'C1', firstName: 'Asha', whatsappOptIn: true, whatsappNumber: '+919800000001' },
      job: { title: 'Engineer', employer: { companyName: 'Acme' } },
    },
  };
  const prisma = {
    employerInterview: {
      findUnique: async () => interview,
      update: async ({ data }: Row) => (statusUpdates.push(data.whatsappStatus), interview),
    },
  };
  let invitations = 0;
  let meetingLinks = 0;
  let reminders = 0;
  const whatsapp = {
    events: { push: () => undefined },
    sendInterviewInvitation: async () => (invitations += 1, send),
    sendMeetingLink: async () => (meetingLinks += 1, { ok: true, outcome: 'accepted' }),
  };
  const webhook = {
    resolveNotifyPhone: (c: Row) => c.whatsappNumber,
    sendReminderNow: async () => (reminders += 1, { ok: send.ok, sent: send }),
  };
  const notify = new InterviewWhatsAppService(prisma as any, whatsapp as any, webhook as any, {} as any, { get: () => undefined } as any);
  const controller = new WhatsAppController({} as any, webhook as any, notify);
  setEnv({ NODE_ENV: 'development', GCP_PROJECT_ID: undefined, WHATSAPP_TASK_SECRET: SECRET, WHATSAPP_TASK_MAX_UNAVAILABLE_RETRIES: undefined });
  return {
    statusUpdates,
    counts: () => ({ invitations, meetingLinks, reminders }),
    invite: (retryHeader?: string) =>
      controller.runTask(SECRET, { type: 'interview_invitation', interviewId: 'IV1' }, retryHeader),
    remind: (retryHeader?: string) =>
      controller.runTask(SECRET, { type: 'interview_reminder', interviewId: 'IV1', kind: '2h' }, retryHeader),
  };
}

const OUTCOMES: Record<string, Row> = {
  accepted: { ok: true, outcome: 'accepted', messageId: 'w' },
  confirmed_duplicate: { ok: true, outcome: 'duplicate', messageId: 'w' },
  in_flight_duplicate: { ok: false, outcome: 'duplicate', messageId: null },
  ambiguous: { ok: false, outcome: 'ambiguous', error: { ambiguous: true } },
  rejected: { ok: false, outcome: 'rejected', error: { error: { code: 132001 } } },
  unavailable: { ok: false, outcome: 'unavailable', error: { error: { code: 'IDEMPOTENCY_UNAVAILABLE' } } },
};

describe('taskRetryPending', () => {
  it('needs the Cloud Tasks retry-count header and a count below the cap', () => {
    assert.equal(taskRetryPending(undefined, {}), false);
    assert.equal(taskRetryPending('', {}), false);
    assert.equal(taskRetryPending('abc', {}), false);
    assert.equal(taskRetryPending('-1', {}), false);
    assert.equal(taskRetryPending('1.5', {}), false);
    for (let n = 0; n < TASK_MAX_UNAVAILABLE_RETRIES; n += 1) assert.equal(taskRetryPending(String(n), {}), true, `attempt ${n}`);
    assert.equal(taskRetryPending(String(TASK_MAX_UNAVAILABLE_RETRIES), {}), false);
    assert.equal(taskRetryPending('99', {}), false);
  });
  it('the cap can be aligned with the queue via WHATSAPP_TASK_MAX_UNAVAILABLE_RETRIES; junk falls back to the default', () => {
    assert.equal(taskRetryPending('4', { WHATSAPP_TASK_MAX_UNAVAILABLE_RETRIES: '6' }), true);
    assert.equal(taskRetryPending('6', { WHATSAPP_TASK_MAX_UNAVAILABLE_RETRIES: '6' }), false);
    assert.equal(taskRetryPending('0', { WHATSAPP_TASK_MAX_UNAVAILABLE_RETRIES: '0' }), false, '0 disables retries');
    assert.equal(taskRetryPending('2', { WHATSAPP_TASK_MAX_UNAVAILABLE_RETRIES: 'many' }), true);
    assert.equal(taskRetryPending('3', { WHATSAPP_TASK_MAX_UNAVAILABLE_RETRIES: '-2' }), false);
  });
});

describe('runTask — interview_invitation outcomes', () => {
  it('unavailable, retries remaining: 503 so Cloud Tasks retries; INVITE_FAILED is NOT written', async () => {
    for (const header of ['0', '1', String(TASK_MAX_UNAVAILABLE_RETRIES - 1)]) {
      const h = harness(OUTCOMES.unavailable);
      await assert.rejects(() => h.invite(header), ServiceUnavailableException, `retry count ${header}`);
      assert.deepEqual(h.statusUpdates, [], 'not marked failed while a retry is coming');
      assert.equal(h.counts().meetingLinks, 0);
    }
  });
  it('unavailable, retries exhausted: 200 and INVITE_FAILED recorded', async () => {
    const h = harness(OUTCOMES.unavailable);
    const res = (await h.invite(String(TASK_MAX_UNAVAILABLE_RETRIES))) as Row;
    assert.equal(res.outcome, 'unavailable');
    assert.deepEqual(h.statusUpdates, ['INVITE_FAILED']);
  });
  it('unavailable without the Cloud Tasks header (manual / local call): never a 503, recorded at once', async () => {
    const h = harness(OUTCOMES.unavailable);
    await h.invite(undefined);
    assert.deepEqual(h.statusUpdates, ['INVITE_FAILED']);
  });
  it('ambiguous is NEVER retried, whatever the attempt number: 200, hold kept, status untouched', async () => {
    for (const header of [undefined, '0', '1', '2', '3', '10']) {
      const h = harness(OUTCOMES.ambiguous);
      const res = (await h.invite(header)) as Row;
      assert.equal(res.outcome, 'ambiguous', String(header));
      assert.deepEqual(h.statusUpdates, [], 'ambiguous must not be relabelled as failed');
      assert.equal(h.counts().meetingLinks, 0);
    }
  });
  it('terminal outcomes stay 200 at every attempt', async () => {
    for (const header of [undefined, '0', '2', '3', '9']) {
      const accepted = harness(OUTCOMES.accepted);
      assert.equal(((await accepted.invite(header)) as Row).outcome, 'accepted');
      assert.deepEqual(accepted.statusUpdates, ['INVITE_SENT']);
      assert.equal(accepted.counts().meetingLinks, 1);

      const rejected = harness(OUTCOMES.rejected);
      assert.equal(((await rejected.invite(header)) as Row).outcome, 'rejected');
      assert.deepEqual(rejected.statusUpdates, ['INVITE_FAILED'], '4xx release: terminal failure, not retried');

      for (const name of ['confirmed_duplicate', 'in_flight_duplicate']) {
        const dup = harness(OUTCOMES[name]);
        assert.equal(((await dup.invite(header)) as Row).outcome, 'duplicate', name);
        assert.deepEqual(dup.statusUpdates, [], 'a duplicate says nothing new');
      }
    }
  });
  it('a custom cap is honoured end to end', async () => {
    const h = harness(OUTCOMES.unavailable);
    setEnv({ WHATSAPP_TASK_MAX_UNAVAILABLE_RETRIES: '1' });
    await assert.rejects(() => h.invite('0'), ServiceUnavailableException);
    assert.deepEqual(h.statusUpdates, []);
    await h.invite('1');
    assert.deepEqual(h.statusUpdates, ['INVITE_FAILED']);
  });
});

describe('runTask — a whole Cloud Tasks delivery sequence (attempt headers 0, 1, 2, …)', () => {
  /** Replays what Cloud Tasks does: re-deliver after every 5xx with TaskRetryCount+1, stop on 2xx. */
  async function deliver(h: ReturnType<typeof harness>, maxQueueAttempts = 100) {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < maxQueueAttempts; attempt += 1) {
      try {
        await h.invite(String(attempt));
        statuses.push(200);
        break;
      } catch (err) {
        assert.ok(err instanceof ServiceUnavailableException);
        statuses.push(503);
      }
    }
    return statuses;
  }

  it('persistently unavailable: exactly cap × 503, then ONE 200 that records INVITE_FAILED (terminal state persisted)', async () => {
    const h = harness(OUTCOMES.unavailable);
    const statuses = await deliver(h);
    assert.deepEqual(statuses, [...Array(TASK_MAX_UNAVAILABLE_RETRIES).fill(503), 200]);
    assert.deepEqual(h.statusUpdates, ['INVITE_FAILED'], 'written once, only at the end');
    assert.equal(h.counts().invitations, TASK_MAX_UNAVAILABLE_RETRIES + 1);
  });

  it('transient: unavailable twice, then accepted → INVITE_SENT only, never INVITE_FAILED, link sent once', async () => {
    const script = [OUTCOMES.unavailable, OUTCOMES.unavailable, OUTCOMES.accepted];
    const send: Row = new Proxy({}, { get: (_t, key) => script[Math.min(attempts, script.length - 1)][key as string] });
    let attempts = 0;
    const h = harness(send);
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 10; attempt += 1) {
      attempts = attempt;
      try {
        await h.invite(String(attempt));
        statuses.push(200);
        break;
      } catch {
        statuses.push(503);
      }
    }
    assert.deepEqual(statuses, [503, 503, 200]);
    assert.deepEqual(h.statusUpdates, ['INVITE_SENT']);
    assert.equal(h.counts().meetingLinks, 1);
  });

  it('ambiguous at any point ends the sequence at once with 200 (no second Meta call is ever asked for)', async () => {
    const h = harness(OUTCOMES.ambiguous);
    assert.deepEqual(await deliver(h), [200]);
    assert.equal(h.counts().invitations, 1);
    assert.deepEqual(h.statusUpdates, []);
  });

  it('KNOWN LIMIT (documented, config-dependent): if the queue stops before cap+1 attempts, no terminal state is written', async () => {
    const h = harness(OUTCOMES.unavailable);
    const statuses = await deliver(h, TASK_MAX_UNAVAILABLE_RETRIES); // queue max_attempts == cap: last attempt is a 503
    assert.deepEqual(statuses, Array(TASK_MAX_UNAVAILABLE_RETRIES).fill(503));
    assert.deepEqual(h.statusUpdates, [], 'queue max_attempts must exceed WHATSAPP_TASK_MAX_UNAVAILABLE_RETRIES');
  });
});

describe('runTask — interview_reminder outcomes', () => {
  it('unavailable: 503 while retries remain, 200 once exhausted or without the header', async () => {
    const h = harness(OUTCOMES.unavailable);
    await assert.rejects(() => h.remind('0'), ServiceUnavailableException);
    await assert.rejects(() => h.remind(String(TASK_MAX_UNAVAILABLE_RETRIES - 1)), ServiceUnavailableException);
    assert.equal(((await h.remind(String(TASK_MAX_UNAVAILABLE_RETRIES))) as Row).sent.outcome, 'unavailable');
    assert.equal(((await h.remind(undefined)) as Row).sent.outcome, 'unavailable');
  });
  it('ambiguous, rejected, duplicate and accepted are never retried', async () => {
    for (const name of ['ambiguous', 'rejected', 'confirmed_duplicate', 'in_flight_duplicate', 'accepted']) {
      for (const header of ['0', '1', '3']) {
        const h = harness(OUTCOMES[name]);
        const res = (await h.remind(header)) as Row;
        assert.equal(res.sent.outcome, OUTCOMES[name].outcome, `${name} @${header}`);
      }
    }
  });
});

describe('runTask — unchanged behaviour', () => {
  it('unknown tasks and a bad secret behave as before', async () => {
    const h = harness(OUTCOMES.accepted);
    void h;
    const controller = new WhatsAppController({} as any, {} as any, {} as any);
    assert.deepEqual(await controller.runTask(SECRET, { type: 'nope' }, '0'), { ok: false, reason: 'unknown_task' });
    await assert.rejects(() => controller.runTask('wrong', { type: 'interview_invitation', interviewId: 'IV1' }, '0'));
  });
});
