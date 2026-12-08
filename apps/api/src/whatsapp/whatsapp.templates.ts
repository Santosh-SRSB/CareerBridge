import type { ReminderKind, WhatsAppTemplateName } from './whatsapp.types';
/** Meta template name mapping — override via env WHATSAPP_TEMPLATE_* */
export const DEFAULT_TEMPLATE_NAMES: Record<WhatsAppTemplateName, string> = {
  INTERVIEW_INVITATION: 'interview_invitation',
  INTERVIEW_CONFIRMATION: 'interview_confirmation',
  INTERVIEW_MEETING_LINK: 'interview_meeting_link',
  JOB_INVITE: 'job_invite',
  INTERVIEW_RESCHEDULE: 'interview_reschedule',
  INTERVIEW_REMINDER_24H: 'interview_reminder_24h',
  INTERVIEW_REMINDER_2H: 'interview_reminder_2h',
  INTERVIEW_REMINDER_15M: 'interview_reminder_15m',
  INTERVIEW_CANCELLED: 'interview_cancelled',
  INTERVIEW_COMPLETED: 'interview_completed',
  INTERVIEW_FEEDBACK_AVAILABLE: 'interview_feedback_available',
  TEST_MESSAGE: 'hello_world',
};

export function resolveTemplateName(
  logical: WhatsAppTemplateName,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = `WHATSAPP_TEMPLATE_${logical}`;
  return env[key]?.trim() || DEFAULT_TEMPLATE_NAMES[logical];
}

export function formatInterviewWhen(date: Date, timeZone = 'Asia/Kolkata') {
  const dateLabel = new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone,
  }).format(date);
  const timeLabel = new Intl.DateTimeFormat('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone,
  }).format(date);
  return { dateLabel, timeLabel };
}

/** Must match the body of the approved `interview_reschedule` Meta template. */
export const RESCHEDULE_REQUEST_TEXT =
  'Your interview needs to be rescheduled. Please select another available date and the time range when you are available.';
export const RESCHEDULE_BUTTON_TEXT = 'Choose Another Time';
export const CONFIRMATION_LINK_NOTE =
  'The interview link is sent via email and will also be shared here with a reminder.';

/** Meta rejects interactive messages whose reply-button titles repeat (#131009 "Duplicate button title"). */
export function uniqueButtonTitles(titles: string[]) {
  const seen = new Set<string>();
  return titles.map((raw, index) => {
    let title = raw.slice(0, 20);
    if (seen.has(title)) {
      const suffix = ` #${index + 1}`;
      title = `${raw.slice(0, 20 - suffix.length)}${suffix}`;
    }
    seen.add(title);
    return title;
  });
}

/** Stands in for a missing company name, matching the interview emails. */
export const INVITATION_COMPANY_FALLBACK = 'Employer';

/** Meta rejects template parameters containing newlines, tabs or runs of more than four spaces. */
export function invitationCompanyName(raw: string | null | undefined) {
  return (raw || '').replace(/\s+/g, ' ').trim() || INVITATION_COMPANY_FALLBACK;
}

/** Body variables {{1}}–{{5}} of the approved `interview_invitation` template, in order. */
export function invitationTemplateParams(input: {
  candidateName: string;
  jobTitle: string;
  scheduledAt: Date;
  companyName: string | null | undefined;
  timeZone?: string;
}) {
  const { dateLabel, timeLabel } = formatInterviewWhen(input.scheduledAt, input.timeZone);
  return [input.candidateName, input.jobTitle, dateLabel, timeLabel, invitationCompanyName(input.companyName)];
}

/**
 * Meta rejects template parameters that are empty, or contain newlines, tabs or runs of more than
 * four spaces (#132018). Collapse whitespace and fall back so a send is never refused for that.
 */
export function templateParam(raw: string | null | undefined, fallback = '-') {
  return (raw || '').replace(/\s+/g, ' ').trim() || fallback;
}

/** WhatsApp only allows free-form messages for 24 hours after the candidate's last message. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Margin so a message sent at the edge of the window is not rejected in flight. */
export const SERVICE_WINDOW_SAFETY_MS = 15 * 60 * 1000;

/**
 * Meta error codes that mean "this template payload was definitively refused" (not approved, paused,
 * disabled, wrong parameters). Nothing was sent, so a free-form fallback cannot duplicate it.
 * Everything else — rate limits (4, 17, 32, 613, 80007, 130429, 131048, 131056), outages (1, 2, 131000,
 * 131016), network errors, timeouts, 5xx — is NOT in this list: the outcome is either "try later" or
 * ambiguous (Meta may have accepted the message), so no fallback is attempted.
 */
const TEMPLATE_REJECTION_CODES = new Set([131008, 131009, 132000, 132001, 132005, 132007, 132012, 132015, 132016]);

export function isTemplateRejection(error: unknown) {
  const code = (error as { error?: { code?: unknown } } | null | undefined)?.error?.code;
  return typeof code === 'number' && TEMPLATE_REJECTION_CODES.has(code);
}

/** Body variables {{1}}–{{3}} of the `job_invite` template. */
export function jobInviteTemplateParams(input: {
  candidateName: string;
  companyName: string | null | undefined;
  jobTitle: string;
}) {
  return [
    templateParam(input.candidateName, 'there'),
    invitationCompanyName(input.companyName),
    templateParam(input.jobTitle, 'a'),
  ];
}

export function buildJobInviteText(input: {
  candidateName: string;
  companyName: string | null | undefined;
  jobTitle: string;
}) {
  return [
    `Hi ${templateParam(input.candidateName, 'there')},`,
    '',
    `${invitationCompanyName(input.companyName)} invited you to apply for ${templateParam(input.jobTitle, 'a job')} on SRSB CareerBridge.`,
    '',
    'Open the app to view the job and apply if interested.',
  ].join('\n');
}

/** Body variables {{1}}–{{4}} of the approved `interview_meeting_link` template. */
export function meetingLinkTemplateParams(input: {
  candidateName: string;
  jobTitle: string;
  companyName: string | null | undefined;
  meetingUrl: string;
}) {
  return [
    templateParam(input.candidateName, 'there'),
    templateParam(input.jobTitle, 'the'),
    invitationCompanyName(input.companyName),
    templateParam(input.meetingUrl),
  ];
}

/** Body variables {{1}}–{{4}} of the approved `interview_confirmation` template. */
export function confirmationTemplateParams(input: {
  candidateName: string;
  scheduledAt: Date;
  timeZone?: string;
  meetingUrl?: string | null;
}) {
  const { dateLabel, timeLabel } = formatInterviewWhen(input.scheduledAt, input.timeZone);
  return [
    templateParam(input.candidateName, 'there'),
    dateLabel,
    timeLabel,
    templateParam(input.meetingUrl),
  ];
}

/** Body variables for `interview_reminder_24h` / `_2h` / `_15m`, in each template's own order. */
export function reminderTemplateParams(
  kind: ReminderKind,
  input: {
    candidateName: string;
    jobTitle: string;
    scheduledAt: Date;
    meetingUrl?: string | null;
    timeZone?: string;
  },
) {
  const { dateLabel, timeLabel } = formatInterviewWhen(input.scheduledAt, input.timeZone);
  const name = templateParam(input.candidateName, 'there');
  const job = templateParam(input.jobTitle, 'your');
  if (kind === '24h') return [name, job, dateLabel, timeLabel];
  if (kind === '2h') return [name, job, timeLabel];
  return [name, job, templateParam(input.meetingUrl)];
}

export const REMINDER_LOGICAL_TEMPLATE: Record<ReminderKind, WhatsAppTemplateName> = {
  '24h': 'INTERVIEW_REMINDER_24H',
  '2h': 'INTERVIEW_REMINDER_2H',
  '15m': 'INTERVIEW_REMINDER_15M',
};

export function buildCancellationText(input: {
  candidateName: string;
  jobTitle: string;
  companyName: string | null | undefined;
  scheduledAt: Date;
  timeZone?: string;
}) {
  const { dateLabel, timeLabel } = formatInterviewWhen(input.scheduledAt, input.timeZone);
  return [
    `Hi ${input.candidateName}, your interview for ${input.jobTitle} at ${invitationCompanyName(input.companyName)} scheduled for ${dateLabel}, ${timeLabel} has been cancelled.`,
    '',
    'You will be notified if it is rescheduled.',
  ].join('\n');
}

/** Body variables {{1}}–{{4}} of the approved `interview_cancelled` template. */
export function cancellationTemplateParams(input: {
  candidateName: string;
  jobTitle: string;
  companyName: string | null | undefined;
  scheduledAt: Date;
  timeZone?: string;
}) {
  const { dateLabel, timeLabel } = formatInterviewWhen(input.scheduledAt, input.timeZone);
  return [
    templateParam(input.candidateName, 'there'),
    templateParam(input.jobTitle, 'your'),
    invitationCompanyName(input.companyName),
    `${dateLabel}, ${timeLabel}`,
  ];
}

/** Body variables {{1}}–{{4}} of the approved `interview_feedback_available` template. */
export function feedbackTemplateParams(input: {
  candidateName: string;
  companyName: string | null | undefined;
  jobTitle: string;
  feedbackUrl: string;
}) {
  return [
    templateParam(input.candidateName, 'there'),
    invitationCompanyName(input.companyName),
    templateParam(input.jobTitle, 'your'),
    templateParam(input.feedbackUrl),
  ];
}

export function buildInvitationText(input: {
  candidateName: string;
  jobTitle: string;
  companyName: string | null | undefined;
  scheduledAt: Date;
  durationMin: number;
  timeZone?: string;
}) {
  const { dateLabel, timeLabel } = formatInterviewWhen(input.scheduledAt, input.timeZone);
  return [
    `Hi ${input.candidateName}`,
    '',
    `You have been invited for an interview for ${input.jobTitle} from ${invitationCompanyName(input.companyName)}.`,
    '',
    `Date: ${dateLabel}`,
    `Time: ${timeLabel}`,
    `Duration: ${input.durationMin} minutes`,
    '',
    'Please confirm your availability.',
  ].join('\n');
}

export function buildConfirmationText(input: {
  candidateName: string;
  scheduledAt: Date;
  timeZone?: string;
  meetingUrl?: string | null;
}) {
  const { dateLabel, timeLabel } = formatInterviewWhen(input.scheduledAt, input.timeZone);
  return [
    `Great, ${input.candidateName}!`,
    '',
    `Your interview is confirmed for ${dateLabel} at ${timeLabel}.`,
    ...(input.meetingUrl ? ['', `Meeting link: ${input.meetingUrl}`] : []),
    '',
    "We'll remind you before the interview.",
    '',
    'Good luck!',
    '',
    CONFIRMATION_LINK_NOTE,
  ].join('\n');
}

export function buildReminderText(
  kind: ReminderKind,
  input: {
    candidateName: string;
    jobTitle: string;
    scheduledAt: Date;
    meetingUrl?: string | null;
    timeZone?: string;
  },
) {
  const { dateLabel, timeLabel } = formatInterviewWhen(input.scheduledAt, input.timeZone);
  if (kind === '24h') {
    return [
      `Hi ${input.candidateName}`,
      '',
      `Reminder: your interview for ${input.jobTitle} is tomorrow at ${timeLabel}.`,
      `Date: ${dateLabel}`,
    ].join('\n');
  }
  if (kind === '2h') {
    return [
      `Hi ${input.candidateName}`,
      '',
      'Your interview starts in 2 hours. Please make sure you have a quiet place and a stable internet connection.',
      `Role: ${input.jobTitle}`,
      `Time: ${timeLabel}`,
    ].join('\n');
  }
  return [
    `Hi ${input.candidateName}`,
    '',
    'Your interview starts in 15 minutes.',
    input.meetingUrl ? `Start here: ${input.meetingUrl}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function confirmPayload(interviewId: string) {
  return `CONFIRM:${interviewId}`;
}

export function reschedulePayload(interviewId: string) {
  return `RESCHEDULE:${interviewId}`;
}

export function slotPayload(interviewId: string, iso: string) {
  return `SLOT:${interviewId}:${iso}`;
}

export function startPayload(interviewId: string) {
  return `START:${interviewId}`;
}

/**
 * The payload simulate-webhook feeds to the real button handler. Shared by the handler and the admin
 * allow-list check so both see exactly the same interview id after `parseInteractivePayload`.
 */
export function simulatedButtonPayload(input: { action: string; interviewId: string; slotIso?: string }) {
  return input.action === 'SLOT' && input.slotIso
    ? `SLOT:${input.interviewId}:${input.slotIso}`
    : `${input.action}:${input.interviewId}`;
}

export function parseInteractivePayload(raw: string | undefined): import('./whatsapp.types').ParsedInteractivePayload {
  if (!raw) return { action: 'UNKNOWN', raw: '' };
  const value = raw.trim();
  if (value.startsWith('CONFIRM:')) {
    return { action: 'CONFIRM', interviewId: value.slice('CONFIRM:'.length), raw: value };
  }
  if (value.startsWith('RESCHEDULE:')) {
    return { action: 'RESCHEDULE', interviewId: value.slice('RESCHEDULE:'.length), raw: value };
  }
  if (value.startsWith('DECLINE:')) {
    return { action: 'DECLINE', interviewId: value.slice('DECLINE:'.length), raw: value };
  }
  if (value.startsWith('START:')) {
    return { action: 'START', interviewId: value.slice('START:'.length), raw: value };
  }
  if (value.startsWith('SLOT:')) {
    const rest = value.slice('SLOT:'.length);
    const split = rest.indexOf(':');
    if (split > 0) {
      return {
        action: 'SLOT',
        interviewId: rest.slice(0, split),
        slotIso: rest.slice(split + 1),
        raw: value,
      };
    }
  }
  const lower = value.toLowerCase();
  if (lower.includes('confirm')) return { action: 'CONFIRM', raw: value };
  if (
    lower.includes('reschedule') ||
    lower.includes('another time') ||
    lower.includes('choose another')
  ) {
    return { action: 'RESCHEDULE', raw: value };
  }
  return { action: 'UNKNOWN', raw: value };
}
