/**
 * System-initiated WhatsApp messages: approved template first; free-form text only as a guarded
 * safety net; idempotent sends. No Graph calls — graphPost is stubbed, the message table is in memory.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WhatsAppService } from './whatsapp.service';
import {
  buildJobInviteText,
  cancellationTemplateParams,
  confirmationTemplateParams,
  feedbackTemplateParams,
  isTemplateRejection,
  jobInviteTemplateParams,
  meetingLinkTemplateParams,
  reminderTemplateParams,
  templateParam,
} from './whatsapp.templates';

type Row = Record<string, any>;

const WHEN = new Date('2026-12-15T05:30:00.000Z'); // 11:00 am IST
const HOUR = 3_600_000;
const IV = '11111111-2222-4333-8444-555555555555';

/** What Meta answers for a template send. */
type TemplateReply =
  | 'ok'
  | 'refused' // 132001: template does not exist / not approved
  | 'rate_limited' // 131056 / 130429
  | 'network' // connection dropped: outcome unknown
  | 'server_error'; // 5xx: outcome unknown

function makeService(
  opts: {
    lastInboundAgoMs?: number | null;
    lookupThrows?: boolean;
    template?: TemplateReply;
    textFails?: boolean;
    env?: Row;
    /** The database refuses to record an outbound message (e.g. unreachable). */
    dbDown?: boolean;
  } = {},
) {
  const sent: Row[] = [];
  const rows: Row[] = [];
  if (opts.lastInboundAgoMs != null) {
    const at = new Date(Date.now() - opts.lastInboundAgoMs);
    rows.push({ direction: 'INBOUND', fromPhone: '919800000001', sentAt: at, createdAt: at, status: 'RECEIVED' });
  }
  const matches = (row: Row, where: Row) => {
    for (const [key, cond] of Object.entries(where)) {
      const value = row[key];
      if (cond && typeof cond === 'object' && 'in' in cond) {
        if (!cond.in.includes(value)) return false;
      } else if (cond && typeof cond === 'object' && 'not' in cond) {
        if (value === cond.not) return false;
      } else if (cond && typeof cond === 'object' && 'gte' in cond) {
        if (!(value >= cond.gte)) return false;
      } else if (value !== cond) return false;
    }
    return true;
  };
  const prisma = {
    whatsAppMessage: {
      findFirst: async ({ where }: Row) => {
        if (opts.lookupThrows && where.direction === 'INBOUND') throw new Error('db down');
        const found = rows.filter((r) => matches(r, where)).sort((a, b) => b.createdAt - a.createdAt);
        return found[0] ?? null;
      },
      findUnique: async ({ where }: Row) =>
        rows.find((r) => r.idempotencyKey && r.idempotencyKey === where.idempotencyKey) ?? null,
      create: async ({ data }: Row) => {
        if (opts.dbDown && data.direction === 'OUTBOUND') throw new Error('connection refused');
        // emulates the UNIQUE index on idempotency_key (NULLs never conflict)
        if (data.idempotencyKey && rows.some((r) => r.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        const row = { id: `rec-${rows.length}`, createdAt: new Date(), ...data };
        rows.push(row);
        return row;
      },
      updateMany: async ({ where, data }: Row) => {
        const hit = rows.filter((r) => matches(r, where));
        for (const r of hit) Object.assign(r, data);
        return { count: hit.length };
      },
      update: async ({ where, data }: Row) => {
        const row = rows.find((r) => r.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
  };
  const svc = new WhatsAppService(
    {
      get: (k: string, d?: unknown) =>
        ({
          WHATSAPP_PHONE_NUMBER_ID: '1',
          WHATSAPP_DISPLAY_PHONE: '+919513791117',
          WHATSAPP_VERIFY_TEMPLATE_URLS: 'false',
          ...opts.env,
        } as Row)[k] ?? d,
    } as any,
    prisma as any,
  );
  (svc as any).graphPost = async (_path: string, payload: Row) => {
    sent.push(payload);
    const isTemplate = payload.type === 'template';
    if (isTemplate) {
      switch (opts.template ?? 'ok') {
        case 'refused':
          return { ok: false, status: 400, data: { error: { code: 132001, message: 'template does not exist' } } };
        case 'rate_limited':
          return { ok: false, status: 429, data: { error: { code: 131056, message: 'pair rate limit' } } };
        case 'network':
          return { ok: false, ambiguous: true, data: { error: { message: 'fetch failed' } } };
        case 'server_error':
          return { ok: false, status: 503, ambiguous: true, data: { error: { code: 2, message: 'service unavailable' } } };
      }
    } else if (opts.textFails) {
      return { ok: false, status: 400, data: { error: { code: 131047, message: 'outside window' } } };
    }
    return { ok: true, status: 200, data: { messages: [{ id: `wamid.${sent.length}` }] } };
  };
  return { svc, sent, rows };
}

const confirmInput = {
  to: '+919800000001',
  candidateName: 'Asha',
  scheduledAt: WHEN,
  interviewId: IV,
  meetingUrl: 'https://meet.google.com/abc',
};
const types = (sent: Row[]) => sent.map((p) => p.type);

describe('template first', () => {
  it('sends the approved template first — even while the 24h window is open', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: 2 * HOUR });
    const res = await svc.sendInterviewConfirmation(confirmInput);
    assert.equal(res.ok, true);
    assert.deepEqual(types(sent), ['template']);
    assert.equal(sent[0].template.name, 'interview_confirmation');
    assert.equal(sent[0].template.language.code, 'en');
    assert.deepEqual(
      sent[0].template.components[0].parameters.map((p: Row) => p.text),
      ['Asha', '15 December 2026', '11:00 am', 'https://meet.google.com/abc'],
    );
  });

  it('reminders use the template for each kind with that template’s own params', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: 72 * HOUR });
    const base = {
      to: '+919800000001',
      candidateName: 'Asha',
      jobTitle: 'Engineer',
      scheduledAt: WHEN,
      interviewId: IV,
      meetingUrl: 'https://meet.google.com/abc',
    };
    for (const kind of ['24h', '2h', '15m'] as const) await svc.sendReminder({ ...base, kind });
    assert.deepEqual(sent.map((p) => p.template.name), [
      'interview_reminder_24h',
      'interview_reminder_2h',
      'interview_reminder_15m',
    ]);
    const params = sent.map((p) => p.template.components[0].parameters.map((x: Row) => x.text));
    assert.deepEqual(params[0], ['Asha', 'Engineer', '15 December 2026', '11:00 am']);
    assert.deepEqual(params[1], ['Asha', 'Engineer', '11:00 am']);
    assert.deepEqual(params[2], ['Asha', 'Engineer', 'https://meet.google.com/abc']);
  });

  it('meeting link, cancellation, feedback and job invite use their templates', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: null });
    await svc.sendMeetingLink({
      to: '+919800000001', candidateName: 'Asha', jobTitle: 'Engineer', companyName: 'Acme',
      meetingUrl: 'https://meet.google.com/abc', interviewId: IV,
    });
    await svc.sendInterviewCancellation({
      to: '+919800000001', candidateName: 'Asha', jobTitle: 'Engineer', companyName: 'Acme', scheduledAt: WHEN, interviewId: IV,
    });
    await svc.sendFeedbackRequest({
      to: '+919800000001', candidateName: 'Asha', companyName: 'Acme', jobTitle: 'Engineer',
      feedbackUrl: 'https://www.srsbcareerbridge.com/interviews/scheduled/I', interviewId: IV,
    });
    await svc.sendJobInvite({ to: '+919800000001', candidateName: 'Asha', companyName: 'Acme', jobTitle: 'Engineer' });
    assert.deepEqual(sent.map((p) => p.template.name), [
      'interview_meeting_link',
      'interview_cancelled',
      'interview_feedback_available',
      'job_invite',
    ]);
    const params = sent.map((p) => p.template.components[0].parameters.map((x: Row) => x.text));
    assert.deepEqual(params[0], ['Asha', 'Engineer', 'Acme', 'https://meet.google.com/abc']);
    assert.deepEqual(params[1], ['Asha', 'Engineer', 'Acme', '15 December 2026, 11:00 am']);
    assert.deepEqual(params[2], ['Asha', 'Acme', 'Engineer', 'https://www.srsbcareerbridge.com/interviews/scheduled/I']);
    assert.deepEqual(params[3], ['Asha', 'Acme', 'Engineer']);
  });
});

describe('free-form fallback is guarded', () => {
  it('template refused + window POSITIVELY open: falls back to plain text', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: HOUR, template: 'refused' });
    const res = await svc.sendInterviewConfirmation(confirmInput);
    assert.equal(res.ok, true);
    assert.deepEqual(types(sent), ['template', 'text']);
  });

  it('template refused + window closed: no text', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: 30 * HOUR, template: 'refused' });
    const res = await svc.sendInterviewConfirmation(confirmInput);
    assert.equal(res.ok, false);
    assert.deepEqual(types(sent), ['template']);
  });

  it('template refused + candidate never wrote: no text', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: null, template: 'refused' });
    assert.equal((await svc.sendInterviewConfirmation(confirmInput)).ok, false);
    assert.deepEqual(types(sent), ['template']);
  });

  it('template refused + window status UNKNOWN (lookup failed): no text', async () => {
    const { svc, sent } = makeService({ lookupThrows: true, template: 'refused' });
    assert.equal((await svc.sendInterviewConfirmation(confirmInput)).ok, false);
    assert.deepEqual(types(sent), ['template']);
  });

  it('window about to close (23h50m) is not treated as open', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: 23 * HOUR + 50 * 60_000, template: 'refused' });
    await svc.sendInterviewConfirmation(confirmInput);
    assert.deepEqual(types(sent), ['template']);
  });

  it('rate limit (even with the window open): no fallback', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: HOUR, template: 'rate_limited' });
    const res = await svc.sendInterviewConfirmation(confirmInput);
    assert.equal(res.ok, false);
    assert.deepEqual(types(sent), ['template']);
  });

  it('ambiguous failures (connection drop, 5xx): no fallback — Meta may already have accepted it', async () => {
    for (const template of ['network', 'server_error'] as const) {
      const { svc, sent } = makeService({ lastInboundAgoMs: HOUR, template });
      const res = await svc.sendInterviewConfirmation(confirmInput);
      assert.equal(res.ok, false, template);
      assert.deepEqual(types(sent), ['template'], template);
    }
  });

  it('both refused: reports failure, no further attempts', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: HOUR, template: 'refused', textFails: true });
    assert.equal((await svc.sendInterviewConfirmation(confirmInput)).ok, false);
    assert.equal(sent.length, 2);
  });

  it('15m reminder: the Start button is the fallback, inside a confirmed window', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: HOUR, template: 'refused' });
    await svc.sendReminder({
      to: '+919800000001', kind: '15m', candidateName: 'Asha', jobTitle: 'Engineer',
      scheduledAt: WHEN, interviewId: IV, meetingUrl: 'https://meet.google.com/abc',
    });
    assert.deepEqual(types(sent), ['template', 'interactive']);
  });

  it('job invite: refused template falls back to text only when the window is open', async () => {
    const open = makeService({ lastInboundAgoMs: HOUR, template: 'refused' });
    assert.equal((await open.svc.sendJobInvite({ to: '+919800000001', candidateName: 'A', companyName: 'Acme', jobTitle: 'Eng' })).ok, true);
    assert.deepEqual(types(open.sent), ['template', 'text']);
    assert.match(open.sent[1].text.body, /Acme invited you to apply for Eng on SRSB CareerBridge\./);

    const closed = makeService({ lastInboundAgoMs: null, template: 'refused' });
    assert.equal((await closed.svc.sendJobInvite({ to: '+919800000001', candidateName: 'A', companyName: 'Acme', jobTitle: 'Eng' })).ok, false);
    assert.deepEqual(types(closed.sent), ['template']);
  });
});

describe('no duplicate messages', () => {
  it('Meta accepted the first request but the response was lost: a retry does not send again', async () => {
    const { svc, sent, rows } = makeService({ lastInboundAgoMs: HOUR, template: 'network' });
    const first = await svc.sendInterviewConfirmation(confirmInput);
    assert.equal(first.ok, false, 'we cannot confirm acceptance');
    assert.equal(rows.find((r) => r.direction === 'OUTBOUND')?.status, 'QUEUED', 'left in doubt, not FAILED');

    const retry = await svc.sendInterviewConfirmation(confirmInput); // e.g. Cloud Tasks retry
    assert.equal(sent.length, 1, 'nothing more reached the Graph API');
    assert.equal(retry.ok, false, 'an unconfirmed message is still not reported as sent');
  });

  it('an identical message Meta already accepted is sent once', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: null });
    assert.equal((await svc.sendInterviewConfirmation(confirmInput)).ok, true);
    const again = await svc.sendInterviewConfirmation(confirmInput);
    assert.equal(again.ok, true);
    assert.equal(sent.length, 1);
  });

  it('a definite rejection is retryable, and a different time is a different message', async () => {
    const failing = makeService({ lastInboundAgoMs: null, template: 'refused' });
    await failing.svc.sendInterviewConfirmation(confirmInput);
    await failing.svc.sendInterviewConfirmation(confirmInput);
    assert.equal(failing.sent.length, 2, 'FAILED records do not block a retry');

    const { svc, sent } = makeService({ lastInboundAgoMs: null });
    await svc.sendInterviewConfirmation(confirmInput);
    await svc.sendInterviewConfirmation({ ...confirmInput, scheduledAt: new Date(WHEN.getTime() + 24 * HOUR) });
    assert.equal(sent.length, 2);
  });

  it('job invite is also sent once per identical request', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: null });
    const input = { to: '+919800000001', candidateName: 'A', companyName: 'Acme', jobTitle: 'Eng' };
    await svc.sendJobInvite(input);
    await svc.sendJobInvite(input);
    assert.equal(sent.length, 1);
  });

  it('an unconfirmed interactive link is not followed by the template (reschedule link)', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: HOUR });
    (svc as any).graphPost = async (_p: string, payload: Row) => {
      sent.push(payload);
      return { ok: false, ambiguous: true, data: { error: { message: 'timeout' } } };
    };
    const res = await svc.sendRescheduleRequestLink({
      to: '+919800000001', interviewId: IV, url: 'https://x/interviews/reschedule/' + IV,
    });
    assert.equal(res.ok, false);
    assert.deepEqual(types(sent), ['interactive'], 'no second message after an unconfirmed first');
  });
});

describe('Meta payload formats', () => {
  it('reschedule template: URL button parameter is {type:text} at button index 0 (suffix = interview id)', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: null });
    await svc.sendTemplate({
      to: '+919800000001',
      logicalTemplate: 'INTERVIEW_RESCHEDULE',
      urlButtonSuffix: IV,
      interviewId: IV,
    });
    const button = sent[0].template.components.find((c: Row) => c.type === 'button');
    assert.deepEqual(button, { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: IV }] });
    assert.equal(sent[0].template.components.some((c: Row) => c.type === 'body'), false, 'template has no body variables');
  });
});

describe('template parameter safety', () => {
  it('collapses newlines / long space runs and never sends an empty parameter', () => {
    assert.equal(templateParam('Senior\n  Engineer\t(Remote)     Team'), 'Senior Engineer (Remote) Team');
    assert.equal(templateParam('   '), '-');
    assert.equal(templateParam(null, 'there'), 'there');
  });

  it('every builder yields the exact variable count of its approved template', () => {
    const when = { scheduledAt: WHEN };
    assert.equal(meetingLinkTemplateParams({ candidateName: 'A', jobTitle: 'J', companyName: null, meetingUrl: 'u' }).length, 4);
    assert.equal(confirmationTemplateParams({ candidateName: 'A', meetingUrl: null, ...when }).length, 4);
    assert.equal(cancellationTemplateParams({ candidateName: 'A', jobTitle: 'J', companyName: 'C', ...when }).length, 4);
    assert.equal(feedbackTemplateParams({ candidateName: 'A', companyName: 'C', jobTitle: 'J', feedbackUrl: 'u' }).length, 4);
    assert.equal(reminderTemplateParams('24h', { candidateName: 'A', jobTitle: 'J', ...when }).length, 4);
    assert.equal(reminderTemplateParams('2h', { candidateName: 'A', jobTitle: 'J', ...when }).length, 3);
    assert.equal(reminderTemplateParams('15m', { candidateName: 'A', jobTitle: 'J', ...when }).length, 3);
    assert.equal(jobInviteTemplateParams({ candidateName: 'A', companyName: 'C', jobTitle: 'J' }).length, 3);
    assert.match(buildJobInviteText({ candidateName: 'A', companyName: null, jobTitle: 'J' }), /Employer invited you to apply for J/);
  });

  it('only definite template refusals qualify for a fallback', () => {
    for (const code of [132000, 132001, 132012, 132015, 132016]) assert.equal(isTemplateRejection({ error: { code } }), true, String(code));
    for (const code of [131056, 130429, 131048, 80007, 4, 17, 131000, 131016, 1, 2, 131047]) {
      assert.equal(isTemplateRejection({ error: { code } }), false, String(code));
    }
    assert.equal(isTemplateRejection({ error: { message: 'fetch failed' } }), false);
    assert.equal(isTemplateRejection(undefined), false);
  });
});
