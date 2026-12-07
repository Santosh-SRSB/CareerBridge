/**
 * System-initiated WhatsApp messages: approved template first, free-form text only as a safety net
 * (and only when the 24-hour service window can accept it). No Graph calls — graphPost is stubbed.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WhatsAppService } from './whatsapp.service';
import {
  cancellationTemplateParams,
  confirmationTemplateParams,
  feedbackTemplateParams,
  meetingLinkTemplateParams,
  reminderTemplateParams,
  templateParam,
} from './whatsapp.templates';

type Row = Record<string, any>;

const WHEN = new Date('2026-12-15T05:30:00.000Z'); // 11:00 am IST
const HOUR = 3_600_000;

function makeService(
  opts: { lastInboundAgoMs?: number | null; lookupThrows?: boolean; templateFails?: boolean; textFails?: boolean } = {},
) {
  const sent: Row[] = [];
  const prisma = {
    whatsAppMessage: {
      findFirst: async () => {
        if (opts.lookupThrows) throw new Error('db down');
        if (opts.lastInboundAgoMs == null) return null;
        const at = new Date(Date.now() - opts.lastInboundAgoMs);
        return { sentAt: at, createdAt: at };
      },
      create: async ({ data }: Row) => ({ id: `rec-${sent.length}`, ...data }),
      update: async () => ({}),
    },
  };
  const svc = new WhatsAppService(
    {
      get: (k: string, d?: unknown) =>
        ({ WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_DISPLAY_PHONE: '+919513791117' } as Row)[k] ?? d,
    } as any,
    prisma as any,
  );
  (svc as any).graphPost = async (_path: string, payload: Row) => {
    sent.push(payload);
    const isTemplate = payload.type === 'template';
    if ((isTemplate && opts.templateFails) || (!isTemplate && opts.textFails)) {
      return { ok: false, data: { error: { code: 132001, message: 'rejected' } } };
    }
    return { ok: true, data: { messages: [{ id: `wamid.${sent.length}` }] } };
  };
  return { svc, sent };
}

const confirmInput = {
  to: '+919800000001',
  candidateName: 'Asha',
  scheduledAt: WHEN,
  interviewId: 'I',
  meetingUrl: 'https://meet.google.com/abc',
};

describe('template first, free-form text as safety net', () => {
  it('sends the approved template first — even while the 24h window is open', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: 2 * HOUR });
    const res = await svc.sendInterviewConfirmation(confirmInput);
    assert.equal(res.ok, true);
    assert.equal(sent.length, 1, 'one send, no duplicate text');
    assert.equal(sent[0].type, 'template');
    assert.equal(sent[0].template.name, 'interview_confirmation');
    assert.equal(sent[0].template.language.code, 'en');
    assert.deepEqual(
      sent[0].template.components[0].parameters.map((p: Row) => p.text),
      ['Asha', '15 December 2026', '11:00 am', 'https://meet.google.com/abc'],
    );
  });

  it('candidate never wrote and the template works: one template send, no window lookup needed', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: null });
    await svc.sendMeetingLink({
      to: '+919800000001',
      candidateName: 'Asha',
      jobTitle: 'Engineer',
      companyName: 'Acme',
      meetingUrl: 'https://meet.google.com/abc',
      interviewId: 'I',
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].template.name, 'interview_meeting_link');
    assert.deepEqual(
      sent[0].template.components[0].parameters.map((p: Row) => p.text),
      ['Asha', 'Engineer', 'Acme', 'https://meet.google.com/abc'],
    );
  });

  it('template rejected + window open: falls back to plain text', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: HOUR, templateFails: true });
    const res = await svc.sendInterviewConfirmation(confirmInput);
    assert.equal(res.ok, true);
    assert.deepEqual(sent.map((p) => p.type), ['template', 'text']);
  });

  it('template rejected + window closed: no doomed text attempt, failure is reported', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: 30 * HOUR, templateFails: true });
    const res = await svc.sendInterviewConfirmation(confirmInput);
    assert.equal(res.ok, false);
    assert.deepEqual(sent.map((p) => p.type), ['template']);
  });

  it('template rejected + candidate never wrote: no text attempt', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: null, templateFails: true });
    const res = await svc.sendInterviewConfirmation(confirmInput);
    assert.equal(res.ok, false);
    assert.equal(sent.length, 1);
  });

  it('window just about to close (23h50m) is treated as closed', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: 23 * HOUR + 50 * 60_000, templateFails: true });
    await svc.sendInterviewConfirmation(confirmInput);
    assert.deepEqual(sent.map((p) => p.type), ['template']);
  });

  it('template rejected + window lookup fails: still tries text once', async () => {
    const { svc, sent } = makeService({ lookupThrows: true, templateFails: true });
    const res = await svc.sendInterviewConfirmation(confirmInput);
    assert.equal(res.ok, true);
    assert.deepEqual(sent.map((p) => p.type), ['template', 'text']);
  });

  it('both fail: reports failure and does not retry further', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: HOUR, templateFails: true, textFails: true });
    const res = await svc.sendInterviewConfirmation(confirmInput);
    assert.equal(res.ok, false);
    assert.equal(sent.length, 2);
  });

  it('reminders: the template for each kind with that template’s own params', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: 72 * HOUR });
    const base = {
      to: '+919800000001',
      candidateName: 'Asha',
      jobTitle: 'Engineer',
      scheduledAt: WHEN,
      interviewId: 'I',
      meetingUrl: 'https://meet.google.com/abc',
    };
    for (const kind of ['24h', '2h', '15m'] as const) await svc.sendReminder({ ...base, kind });
    assert.deepEqual(sent.map((p) => p.template.name), [
      'interview_reminder_24h',
      'interview_reminder_2h',
      'interview_reminder_15m',
    ]);
    const texts = sent.map((p) => p.template.components[0].parameters.map((x: Row) => x.text));
    assert.deepEqual(texts[0], ['Asha', 'Engineer', '15 December 2026', '11:00 am']);
    assert.deepEqual(texts[1], ['Asha', 'Engineer', '11:00 am']);
    assert.deepEqual(texts[2], ['Asha', 'Engineer', 'https://meet.google.com/abc']);
  });

  it('15m reminder: template first; the Start button is the safety net inside the window', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: HOUR, templateFails: true });
    await svc.sendReminder({
      to: '+919800000001',
      kind: '15m',
      candidateName: 'Asha',
      jobTitle: 'Engineer',
      scheduledAt: WHEN,
      interviewId: 'I',
      meetingUrl: 'https://meet.google.com/abc',
    });
    assert.deepEqual(sent.map((p) => p.type), ['template', 'interactive']);
  });

  it('cancellation and feedback use their templates', async () => {
    const { svc, sent } = makeService({ lastInboundAgoMs: null });
    await svc.sendInterviewCancellation({
      to: '+919800000001',
      candidateName: 'Asha',
      jobTitle: 'Engineer',
      companyName: 'Acme',
      scheduledAt: WHEN,
      interviewId: 'I',
    });
    await svc.sendFeedbackRequest({
      to: '+919800000001',
      candidateName: 'Asha',
      companyName: 'Acme',
      jobTitle: 'Engineer',
      feedbackUrl: 'https://www.srsbcareerbridge.com/interviews/scheduled/I',
      interviewId: 'I',
    });
    assert.deepEqual(sent.map((p) => p.template.name), ['interview_cancelled', 'interview_feedback_available']);
    assert.deepEqual(
      sent[0].template.components[0].parameters.map((x: Row) => x.text),
      ['Asha', 'Engineer', 'Acme', '15 December 2026, 11:00 am'],
    );
    assert.deepEqual(
      sent[1].template.components[0].parameters.map((x: Row) => x.text),
      ['Asha', 'Acme', 'Engineer', 'https://www.srsbcareerbridge.com/interviews/scheduled/I'],
    );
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
  });
});
