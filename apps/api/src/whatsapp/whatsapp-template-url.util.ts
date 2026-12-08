/**
 * A WhatsApp template's URL-button base is fixed inside Meta (approved text), it is NOT taken from
 * this server's environment — only the `{{1}}` suffix is. A template approved for the DEV site would
 * therefore deliver production candidates to the DEV website. These helpers decide, from the
 * template definition Meta returns, whether a template's button points at THIS environment's site.
 */

export type TemplateUrlVerdict =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'template_not_found'
        | 'template_not_approved'
        | 'no_url_button'
        | 'url_target_mismatch'
        | 'lookup_failed'
        | 'verification_not_configured';
    };

type MetaTemplate = {
  name?: string;
  status?: string;
  language?: string;
  components?: Array<{ type?: string; buttons?: Array<{ type?: string; url?: string }> }>;
};

/** `https://www.Example.com/a/b/` → `example.com/a/b/` (scheme, `www.` and host case are not significant). */
function normaliseUrlPrefix(value: string): string | null {
  try {
    const url = new URL(value.replace(/\{\{\s*\d+\s*\}\}.*$/, ''));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const host = url.host.toLowerCase().replace(/^www\./, '');
    return `${host}${url.pathname}`;
  } catch {
    return null;
  }
}

/**
 * @param templates       `data` array of Meta's `/{waba}/message_templates?name=…` response
 * @param expectedPrefix  what the button URL must start with, e.g. `https://careerbridge.com/interviews/reschedule/`
 */
export function judgeTemplateUrl(
  templates: unknown,
  input: { name: string; language: string; expectedPrefix: string },
): TemplateUrlVerdict {
  if (!Array.isArray(templates)) return { ok: false, reason: 'lookup_failed' };
  const candidates = (templates as MetaTemplate[]).filter(
    (template) => template?.name === input.name && template?.language === input.language,
  );
  if (!candidates.length) return { ok: false, reason: 'template_not_found' };
  const approved = candidates.find((template) => template.status === 'APPROVED');
  if (!approved) return { ok: false, reason: 'template_not_approved' };
  const buttons = (approved.components ?? [])
    .filter((component) => component?.type === 'BUTTONS')
    .flatMap((component) => component.buttons ?? [])
    .filter((button) => button?.type === 'URL' && typeof button.url === 'string');
  if (!buttons.length) return { ok: false, reason: 'no_url_button' };
  const expected = normaliseUrlPrefix(input.expectedPrefix);
  if (!expected) return { ok: false, reason: 'verification_not_configured' };
  const actual = normaliseUrlPrefix(buttons[0].url as string);
  return actual === expected ? { ok: true } : { ok: false, reason: 'url_target_mismatch' };
}
