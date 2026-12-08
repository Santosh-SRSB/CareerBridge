import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  bodyVariableCount,
  buildTemplateMessagePayload,
  effectiveVariableSpecs,
  mapMetaStatus,
  parseMetaTemplate,
  renderTemplatePreview,
  resolveTemplateParams,
  templateExecutionBlockers,
  unsupportedComponentReasons,
  type TemplateRecord,
} from './campaign-template.util';

const template = (over: Partial<TemplateRecord> = {}): TemplateRecord => ({
  id: 't1',
  name: 'careerbridge_multiple_opportunities',
  language: 'en',
  category: 'MARKETING',
  status: 'APPROVED',
  statusSource: 'META',
  active: true,
  bodyText: 'Hi {{1}}, new roles are open.',
  bodyVariableCount: 1,
  variableMapping: [],
  headerText: '🚀 HIRING ALERT',
  footerText: 'Your Career. Your Opportunity. Your Bridge.',
  ctaLabel: 'Apply Now',
  ctaUrl: 'https://careerbridge.srsb.in',
  components: null,
  ...over,
});

describe('template status and execution gate', () => {
  it('never maps anything to APPROVED except Meta’s own APPROVED', () => {
    assert.equal(mapMetaStatus('APPROVED'), 'APPROVED');
    assert.equal(mapMetaStatus('approved'), 'APPROVED');
    for (const raw of ['PENDING', 'IN_APPEAL', 'REJECTED', 'PAUSED', 'FLAGGED', 'DISABLED', 'DELETED', '', undefined, 'SOMETHING_NEW']) {
      assert.notEqual(mapMetaStatus(raw as string), 'APPROVED', String(raw));
    }
    assert.equal(mapMetaStatus('PENDING'), 'PENDING_REVIEW');
    assert.equal(mapMetaStatus('SOMETHING_NEW'), 'UNKNOWN');
  });

  it('blocks pending, rejected, paused, inactive and body-less templates', () => {
    assert.deepEqual(templateExecutionBlockers(template()), []);
    for (const status of ['PENDING_REVIEW', 'REJECTED', 'PAUSED', 'DISABLED', 'UNKNOWN']) {
      const blockers = templateExecutionBlockers(template({ status }));
      assert.ok(blockers.length >= 1 && /cannot be sent until it is approved/.test(blockers[0]!), status);
    }
    assert.ok(templateExecutionBlockers(template({ active: false })).some((b) => /activated/.test(b)));
    assert.ok(templateExecutionBlockers(template({ bodyText: null })).some((b) => /body/.test(b)));
    assert.deepEqual(templateExecutionBlockers(null), ['No template selected.']);
  });

  it('the seeded pending template is not executable even when activated by mistake', () => {
    assert.ok(templateExecutionBlockers(template({ status: 'PENDING_REVIEW', active: true })).length > 0);
  });

  it('blocks structures campaigns cannot fill in (media headers, variable URLs, flows)', () => {
    assert.equal(unsupportedComponentReasons([{ type: 'HEADER', format: 'IMAGE' }]).length, 1);
    assert.equal(unsupportedComponentReasons([{ type: 'HEADER', format: 'TEXT', text: 'Hi {{1}}' }]).length, 1);
    assert.equal(unsupportedComponentReasons([{ type: 'BUTTONS', buttons: [{ type: 'URL', url: 'https://x.in/{{1}}' }] }]).length, 1);
    assert.equal(unsupportedComponentReasons([{ type: 'BUTTONS', buttons: [{ type: 'FLOW' }] }]).length, 1);
    assert.deepEqual(
      unsupportedComponentReasons([{ type: 'HEADER', format: 'TEXT', text: '🚀 HIRING ALERT' }, { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Apply Now', url: 'https://careerbridge.srsb.in' }] }]),
      [],
    );
    assert.ok(templateExecutionBlockers(template({ components: [{ type: 'HEADER', format: 'VIDEO' }] })).length > 0);
  });
});

describe('Meta template retrieval parsing', () => {
  it('extracts header, body, footer and the static URL CTA', () => {
    const parsed = parseMetaTemplate({
      id: 123,
      name: 'careerbridge_multiple_opportunities',
      language: 'en',
      category: 'marketing',
      status: 'PENDING',
      components: [
        { type: 'HEADER', format: 'TEXT', text: '🚀 HIRING ALERT' },
        { type: 'BODY', text: 'Hi {{1}}, see {{2}}' },
        { type: 'FOOTER', text: 'Your Career. Your Opportunity. Your Bridge.' },
        { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Apply Now', url: 'https://careerbridge.srsb.in' }] },
      ],
    });
    assert.equal(parsed.status, 'PENDING_REVIEW');
    assert.equal(parsed.category, 'MARKETING');
    assert.equal(parsed.headerText, '🚀 HIRING ALERT');
    assert.equal(parsed.bodyVariableCount, 2);
    assert.equal(parsed.ctaLabel, 'Apply Now');
    assert.equal(parsed.ctaUrl, 'https://careerbridge.srsb.in');
    assert.equal(parsed.rejectedReason, null);
    assert.equal(parseMetaTemplate({ name: 'x', language: 'en', status: 'REJECTED', rejected_reason: 'INVALID_FORMAT' }).rejectedReason, 'INVALID_FORMAT');
  });

  it('counts the highest placeholder index', () => {
    assert.equal(bodyVariableCount('no variables'), 0);
    assert.equal(bodyVariableCount('{{1}} and {{ 3 }}'), 3);
    assert.equal(bodyVariableCount(null), 0);
  });
});

describe('variable mapping, params and payload', () => {
  it('campaign overrides win over the template default mapping', () => {
    const specs = effectiveVariableSpecs(
      { bodyVariableCount: 2, variableMapping: [{ index: 1, source: 'STATIC', staticValue: 'A' }, { index: 2, source: 'STATIC', staticValue: 'B' }] },
      { '2': { source: 'COLUMN', column: 'City' } },
    );
    assert.deepEqual(specs.map((s) => [s.index, s.source]), [[1, 'STATIC'], [2, 'COLUMN']]);
  });

  it('reports unmapped variables as missing', () => {
    assert.equal(effectiveVariableSpecs({ bodyVariableCount: 2, variableMapping: [] }, { '1': { source: 'CANDIDATE_NAME' } }).length, 1);
  });

  it('resolves values, applies fallbacks, sanitises and reports missing ones', () => {
    const specs = [
      { index: 1, source: 'COLUMN' as const, column: 'City', fallback: 'your city' },
      { index: 2, source: 'CANDIDATE_NAME' as const },
      { index: 3, source: 'STATIC' as const, staticValue: 'Hello' },
    ];
    assert.deepEqual(resolveTemplateParams(specs, { valuesByHeader: { City: '' }, candidateName: 'Asha\nK' }), { ok: true, params: ['your city', 'Asha K', 'Hello'] });
    const missing = resolveTemplateParams([{ index: 1, source: 'CANDIDATE_NAME' }], { valuesByHeader: {}, candidateName: null });
    assert.equal(missing.ok, false);
    assert.equal(!missing.ok && missing.reason, 'MISSING_VARIABLE');
    assert.equal(resolveTemplateParams([{ index: 1, source: 'STATIC', staticValue: 'x'.repeat(2000) }], { valuesByHeader: {}, candidateName: null }).ok, false);
  });

  it('builds the Cloud API payload with callback data and without empty components', () => {
    const withParams = buildTemplateMessagePayload({ to: '919876543210', templateName: 'tpl', language: 'en', params: ['Asha'], opaqueData: 'cbr:1' });
    assert.equal(withParams.type, 'template');
    assert.equal(withParams.template.language.code, 'en');
    assert.deepEqual((withParams.template as any).components[0].parameters, [{ type: 'text', text: 'Asha' }]);
    assert.equal(withParams.biz_opaque_callback_data, 'cbr:1');
    const none = buildTemplateMessagePayload({ to: '1', templateName: 'tpl', language: 'en', params: [] });
    assert.equal('components' in none.template, false);
    assert.equal('biz_opaque_callback_data' in none, false);
  });

  it('previews the message and never invents a body that has not been synced', () => {
    const preview = renderTemplatePreview(template(), ['Asha']);
    assert.equal(preview.body, 'Hi Asha, new roles are open.');
    assert.deepEqual(preview.button, { label: 'Apply Now', url: 'https://careerbridge.srsb.in' });
    assert.equal(preview.header, '🚀 HIRING ALERT');
    const unsynced = renderTemplatePreview(template({ bodyText: null }), []);
    assert.equal(unsynced.body, null);
    assert.equal(unsynced.bodyAvailable, false);
  });
});
