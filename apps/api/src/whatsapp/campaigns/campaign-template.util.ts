import type { TemplateStatus } from './campaign.constants';

export type VariableSource = 'COLUMN' | 'STATIC' | 'CANDIDATE_NAME';

export type TemplateVariableSpec = {
  /** 1-based Meta body placeholder index ({{1}}). */
  index: number;
  label?: string;
  source: VariableSource;
  column?: string;
  staticValue?: string;
  /** Used when the mapped value is blank for a recipient. */
  fallback?: string;
};

export type TemplateRecord = {
  id: string;
  name: string;
  language: string;
  category: string;
  status: string;
  statusSource: string;
  active: boolean;
  displayName?: string | null;
  headerText?: string | null;
  bodyText?: string | null;
  footerText?: string | null;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  bodyVariableCount: number;
  variableMapping: unknown;
  components?: unknown;
};

export type MetaTemplateSummary = {
  id: string | null;
  name: string;
  language: string;
  category: string;
  status: TemplateStatus;
  rawStatus: string;
  rejectedReason: string | null;
  headerText: string | null;
  bodyText: string | null;
  footerText: string | null;
  ctaLabel: string | null;
  ctaUrl: string | null;
  bodyVariableCount: number;
  components: unknown[];
};

const MAX_PARAM_LENGTH = 1024;

export function bodyVariableCount(bodyText: string | null | undefined): number {
  if (!bodyText) return 0;
  let max = 0;
  for (const match of bodyText.matchAll(/\{\{\s*(\d+)\s*\}\}/g)) max = Math.max(max, Number(match[1]));
  return max;
}

/** Maps Meta's template `status` field to ours. Nothing is ever mapped to APPROVED except Meta's own APPROVED. */
export function mapMetaStatus(raw: string | null | undefined): TemplateStatus {
  switch ((raw || '').toUpperCase()) {
    case 'APPROVED':
      return 'APPROVED';
    case 'PENDING':
    case 'IN_APPEAL':
      return 'PENDING_REVIEW';
    case 'REJECTED':
      return 'REJECTED';
    case 'PAUSED':
    case 'FLAGGED':
      return 'PAUSED';
    case 'DISABLED':
    case 'DELETED':
    case 'PENDING_DELETION':
    case 'ARCHIVED':
    case 'LIMIT_EXCEEDED':
      return 'DISABLED';
    default:
      return 'UNKNOWN';
  }
}

type MetaComponent = {
  type?: string;
  format?: string;
  text?: string;
  buttons?: Array<{ type?: string; text?: string; url?: string }>;
};

/** Normalises one entry of Meta's GET /{waba}/message_templates response. */
export function parseMetaTemplate(raw: Record<string, unknown>): MetaTemplateSummary {
  const components = (Array.isArray(raw.components) ? raw.components : []) as MetaComponent[];
  const byType = (type: string) => components.find((c) => (c.type || '').toUpperCase() === type);
  const header = byType('HEADER');
  const body = byType('BODY');
  const footer = byType('FOOTER');
  const buttons = byType('BUTTONS')?.buttons ?? [];
  const urlButton = buttons.find((b) => (b.type || '').toUpperCase() === 'URL');
  const rawStatus = String(raw.status ?? '');
  return {
    id: raw.id != null ? String(raw.id) : null,
    name: String(raw.name ?? ''),
    language: String(raw.language ?? ''),
    category: String(raw.category ?? 'MARKETING').toUpperCase(),
    status: mapMetaStatus(rawStatus),
    rawStatus,
    rejectedReason: raw.rejected_reason && raw.rejected_reason !== 'NONE' ? String(raw.rejected_reason) : null,
    headerText: header && (header.format || 'TEXT').toUpperCase() === 'TEXT' ? (header.text ?? null) : null,
    bodyText: body?.text ?? null,
    footerText: footer?.text ?? null,
    ctaLabel: urlButton?.text ?? null,
    ctaUrl: urlButton?.url ?? null,
    bodyVariableCount: bodyVariableCount(body?.text),
    components,
  };
}

/**
 * Structures the campaign sender cannot fill in. Anything listed here makes the template non-executable
 * instead of failing message by message at Meta.
 */
export function unsupportedComponentReasons(components: unknown): string[] {
  const reasons: string[] = [];
  if (!Array.isArray(components)) return reasons;
  for (const raw of components as MetaComponent[]) {
    const type = (raw.type || '').toUpperCase();
    if (type === 'HEADER') {
      const format = (raw.format || 'TEXT').toUpperCase();
      if (format !== 'TEXT') reasons.push(`Header format ${format} needs a media parameter, which campaigns do not send.`);
      else if (/\{\{/.test(raw.text || '')) reasons.push('Header contains a variable, which campaigns do not send.');
    }
    if (type === 'BUTTONS') {
      for (const button of raw.buttons ?? []) {
        const buttonType = (button.type || '').toUpperCase();
        if (buttonType === 'URL' && /\{\{/.test(button.url || '')) {
          reasons.push('A URL button contains a variable; only static website buttons are supported.');
        } else if (['FLOW', 'COPY_CODE', 'OTP', 'MPM', 'SPM', 'CATALOG'].includes(buttonType)) {
          reasons.push(`Button type ${buttonType} needs parameters, which campaigns do not send.`);
        }
      }
    }
    if (['CAROUSEL', 'LIMITED_TIME_OFFER'].includes(type)) reasons.push(`Component ${type} is not supported by campaigns.`);
  }
  return reasons;
}

export function parseVariableMapping(value: unknown): TemplateVariableSpec[] {
  if (!Array.isArray(value)) return [];
  const out: TemplateVariableSpec[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const v = item as Record<string, unknown>;
    const index = Number(v.index);
    const source = String(v.source ?? '').toUpperCase();
    if (!Number.isInteger(index) || index < 1) continue;
    if (source !== 'COLUMN' && source !== 'STATIC' && source !== 'CANDIDATE_NAME') continue;
    out.push({
      index,
      label: typeof v.label === 'string' ? v.label : undefined,
      source,
      column: typeof v.column === 'string' && v.column ? v.column : undefined,
      staticValue: typeof v.staticValue === 'string' ? v.staticValue : undefined,
      fallback: typeof v.fallback === 'string' && v.fallback ? v.fallback : undefined,
    });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Per-campaign overrides win over the template's default mapping. */
export function effectiveVariableSpecs(
  template: Pick<TemplateRecord, 'bodyVariableCount' | 'variableMapping'>,
  overrides: unknown,
): TemplateVariableSpec[] {
  const base = parseVariableMapping(template.variableMapping);
  const campaign = parseVariableMapping(
    overrides && typeof overrides === 'object' && !Array.isArray(overrides)
      ? Object.entries(overrides as Record<string, Record<string, unknown>>).map(([index, v]) => ({ index: Number(index), ...v }))
      : overrides,
  );
  const merged = new Map<number, TemplateVariableSpec>();
  for (const spec of base) merged.set(spec.index, spec);
  for (const spec of campaign) merged.set(spec.index, { ...merged.get(spec.index), ...spec });
  const specs: TemplateVariableSpec[] = [];
  for (let i = 1; i <= template.bodyVariableCount; i += 1) {
    const spec = merged.get(i);
    if (spec) specs.push(spec);
  }
  return specs;
}

/** Why a template cannot run right now. Empty array = executable. Never infers approval. */
export function templateExecutionBlockers(template: TemplateRecord | null | undefined): string[] {
  if (!template) return ['No template selected.'];
  const blockers: string[] = [];
  if (template.status !== 'APPROVED') {
    const label = template.status.replace(/_/g, ' ').toLowerCase();
    blockers.push(`Template "${template.name}" is ${label} on Meta and cannot be sent until it is approved.`);
  }
  if (!template.active) blockers.push(`Template "${template.name}" has not been activated by a Super Admin.`);
  if (!template.name.trim() || !template.language.trim()) blockers.push('Template name and language must be configured.');
  if (!template.bodyText?.trim()) {
    blockers.push(
      'The approved template body is not configured. Sync the template from Meta (or enter the approved body text) so its variables can be verified.',
    );
  }
  // Variable mappings are checked per campaign (they can be overridden there), not on the template itself.
  blockers.push(...unsupportedComponentReasons(template.components));
  return blockers;
}

/** Meta rejects newlines, tabs and 4+ consecutive spaces inside body parameters. */
export function sanitizeTemplateParam(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim();
}

export type ParamResolution = { ok: true; params: string[] } | { ok: false; reason: 'MISSING_VARIABLE' | 'INVALID_VARIABLE'; detail: string };

export function resolveTemplateParams(
  specs: TemplateVariableSpec[],
  row: { valuesByHeader: Record<string, string>; candidateName: string | null },
): ParamResolution {
  const params: string[] = [];
  for (const spec of specs) {
    let raw = '';
    if (spec.source === 'COLUMN') raw = spec.column ? (row.valuesByHeader[spec.column] ?? '') : '';
    else if (spec.source === 'STATIC') raw = spec.staticValue ?? '';
    else raw = row.candidateName ?? '';
    let value = sanitizeTemplateParam(raw);
    if (!value && spec.fallback) value = sanitizeTemplateParam(spec.fallback);
    if (!value) {
      const label = spec.label || `variable {{${spec.index}}}`;
      return { ok: false, reason: 'MISSING_VARIABLE', detail: `Missing value for ${label}${spec.column ? ` (column "${spec.column}")` : ''}.` };
    }
    if (value.length > MAX_PARAM_LENGTH) {
      return { ok: false, reason: 'INVALID_VARIABLE', detail: `Value for {{${spec.index}}} is longer than ${MAX_PARAM_LENGTH} characters.` };
    }
    params.push(value);
  }
  return { ok: true, params };
}

/** Cloud API payload for one recipient. Static website CTA buttons and text headers need no components. */
export function buildTemplateMessagePayload(input: {
  to: string;
  templateName: string;
  language: string;
  params: string[];
  opaqueData?: string;
}) {
  const components = input.params.length
    ? [{ type: 'body', parameters: input.params.map((text) => ({ type: 'text', text })) }]
    : [];
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: input.to,
    type: 'template',
    template: {
      name: input.templateName,
      language: { code: input.language },
      ...(components.length ? { components } : {}),
    },
    // Echoed back in status webhooks: lets an uncertain submission be matched to its recipient.
    ...(input.opaqueData ? { biz_opaque_callback_data: input.opaqueData } : {}),
  };
}

export type TemplatePreview = {
  header: string | null;
  body: string | null;
  footer: string | null;
  button: { label: string; url: string } | null;
  bodyAvailable: boolean;
};

/** Message preview. When the body text has not been synced from Meta yet it is reported as unavailable, never invented. */
export function renderTemplatePreview(template: TemplateRecord, params: string[]): TemplatePreview {
  const body = template.bodyText
    ? template.bodyText.replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, n: string) => params[Number(n) - 1] ?? `{{${n}}}`)
    : null;
  return {
    header: template.headerText ?? null,
    body,
    footer: template.footerText ?? null,
    button: template.ctaLabel && template.ctaUrl ? { label: template.ctaLabel, url: template.ctaUrl } : null,
    bodyAvailable: Boolean(template.bodyText),
  };
}

export function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.hostname);
  } catch {
    return false;
  }
}
