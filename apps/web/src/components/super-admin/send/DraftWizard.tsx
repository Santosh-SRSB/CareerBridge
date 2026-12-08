'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  configureCampaign,
  confirmCampaign,
  discardCampaignDraft,
  downloadCampaignValidationReport,
  getCampaignPreview,
  listCampaignTemplates,
} from '@/lib/api';
import {
  confirmGate,
  formatCount,
  initialVariableDrafts,
  newIdempotencyKey,
  reasonLabel,
  suggestedCampaignName,
  templateStatusLabel,
  templateStatusTone,
  validationLabel,
  variableDraftErrors,
  variablesPayload,
  type CampaignDetail,
  type CampaignPreview,
  type CampaignTemplate,
  type VariableDraft,
  type VariableSource,
} from '@/lib/whatsapp-campaigns';
import { ActionBtn } from '../admin-tab-ui';
import { FlashNotice, Pill, SectionCard, StatCard, errorText, useReportDownload, type Flash } from './send-ui';

const CONFIRM_KEY_PREFIX = 'cb-campaign-confirm-key:';

/** One key per campaign draft, kept for the tab session so a double click or a refresh can never queue it twice. */
function confirmKeyFor(campaignId: string): string {
  try {
    const existing = window.sessionStorage.getItem(CONFIRM_KEY_PREFIX + campaignId);
    if (existing) return existing;
    const fresh = newIdempotencyKey();
    window.sessionStorage.setItem(CONFIRM_KEY_PREFIX + campaignId, fresh);
    return fresh;
  } catch {
    return newIdempotencyKey();
  }
}

function PreviewBubble({ preview }: { preview: CampaignPreview }) {
  const p = preview.preview;
  return (
    <div className="mx-auto max-w-sm rounded-xl bg-[#e7ffdb] p-3 text-sm text-slate-900 shadow" data-testid="template-preview">
      {p.header ? <p className="mb-1 font-bold">{p.header}</p> : null}
      {p.bodyAvailable ? (
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{p.body}</p>
      ) : (
        <p className="italic text-slate-600">
          The approved message body has not been loaded from Meta yet, so a text preview is not available. Nothing is invented here.
        </p>
      )}
      {p.footer ? <p className="mt-2 text-xs text-slate-600">{p.footer}</p> : null}
      {p.button ? (
        <div className="mt-2 rounded-md bg-white px-3 py-1.5 text-center text-sm font-semibold text-sky-700">{p.button.label}</div>
      ) : null}
      {preview.sample ? (
        <p className="mt-2 text-[11px] text-slate-500">
          Sample from row {preview.sample.rowNumber}
          {preview.sample.candidateName ? ` (${preview.sample.candidateName})` : ''}.
        </p>
      ) : null}
    </div>
  );
}

export function DraftWizard({ detail, onUpdated }: { detail: CampaignDetail; onUpdated: (next: CampaignDetail) => void }) {
  const router = useRouter();
  const { campaign, validation } = detail;
  const columns = useMemo(() => campaign.columns ?? [], [campaign.columns]);
  const report = useReportDownload();

  // ---- mapping
  const stored = campaign.columnMapping;
  const [phoneColumn, setPhoneColumn] = useState(stored?.phoneColumn ?? detail.suggestion?.phoneColumn ?? '');
  const [nameColumn, setNameColumn] = useState(stored?.nameColumn ?? detail.suggestion?.nameColumn ?? '');
  const [emailColumn, setEmailColumn] = useState(stored?.emailColumn ?? detail.suggestion?.emailColumn ?? '');
  const [country, setCountry] = useState(campaign.defaultCountry ?? '');
  const [mappingFlash, setMappingFlash] = useState<Flash>(null);
  const [mappingBusy, setMappingBusy] = useState(false);

  // ---- template
  const [templates, setTemplates] = useState<CampaignTemplate[] | null>(null);
  const [templateId, setTemplateId] = useState<string>(detail.template?.id ?? '');
  const [edited, setEdited] = useState<{ templateId: string; drafts: Record<number, VariableDraft> } | null>(null);
  const [templateFlash, setTemplateFlash] = useState<Flash>(null);
  const [templateBusy, setTemplateBusy] = useState(false);

  // ---- preview + confirm
  const [preview, setPreview] = useState<CampaignPreview | null>(null);
  const [previewFlash, setPreviewFlash] = useState<Flash>(null);
  const [name, setName] = useState(campaign.name ?? suggestedCampaignName());
  const [attested, setAttested] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirmFlash, setConfirmFlash] = useState<Flash>(null);
  const [confirming, setConfirming] = useState(false);
  const confirmingRef = useRef(false);

  useEffect(() => {
    listCampaignTemplates()
      .then((r) => setTemplates(r.items))
      .catch((err) => setTemplateFlash({ tone: 'error', text: errorText(err, 'Could not load templates.') }));
  }, []);

  const selected = useMemo(() => templates?.find((t) => t.id === templateId) ?? detail.template ?? null, [templates, templateId, detail.template]);

  const seeded = useMemo(() => initialVariableDrafts(selected, campaign.columnMapping), [selected, campaign.columnMapping]);
  const drafts = edited && edited.templateId === selected?.id ? edited.drafts : seeded;

  const savedTemplateId = detail.template?.id ?? '';
  useEffect(() => {
    if (!savedTemplateId) return undefined;
    let cancelled = false;
    getCampaignPreview(campaign.id)
      .then((p) => {
        if (cancelled) return;
        setPreview(p);
        setPreviewFlash(null);
      })
      .catch((err) => {
        if (!cancelled) setPreviewFlash({ tone: 'error', text: errorText(err, 'Could not build the preview.') });
      });
    return () => {
      cancelled = true;
    };
  }, [campaign.id, savedTemplateId, validation.eligible, campaign.columnMapping]);

  async function saveMapping() {
    setMappingBusy(true);
    setMappingFlash(null);
    try {
      const next = await configureCampaign(campaign.id, {
        phoneColumn,
        nameColumn: nameColumn || null,
        emailColumn: emailColumn || null,
        defaultCountry: country.trim() ? country.trim().toUpperCase() : undefined,
      });
      onUpdated(next);
      setMappingFlash({ tone: 'ok', text: 'Mapping applied. Every row was validated again.' });
    } catch (err) {
      setMappingFlash({ tone: 'error', text: errorText(err) });
    } finally {
      setMappingBusy(false);
    }
  }

  const variableErrors = selected ? variableDraftErrors(drafts, columns, selected.bodyVariableCount) : [];

  async function saveTemplate() {
    if (!selected) return;
    if (variableErrors.length) {
      setTemplateFlash({ tone: 'error', text: variableErrors[0]! });
      return;
    }
    setTemplateBusy(true);
    setTemplateFlash(null);
    try {
      const next = await configureCampaign(campaign.id, {
        templateId: selected.id,
        variables: selected.bodyVariableCount > 0 ? variablesPayload(drafts) : {},
      });
      onUpdated(next);
      setTemplateFlash({ tone: 'ok', text: 'Template and variables saved. Rows were validated against the mapping.' });
    } catch (err) {
      setTemplateFlash({ tone: 'error', text: errorText(err) });
    } finally {
      setTemplateBusy(false);
    }
  }

  const gate = confirmGate({ detail, name, acknowledged, attested });
  const templateDirty =
    Boolean(selected) && (savedTemplateId !== selected?.id || JSON.stringify(variablesPayload(drafts)) !== JSON.stringify(variablesPayload(initialVariableDrafts(detail.template, campaign.columnMapping))));

  async function confirm() {
    if (!gate.ok || confirmingRef.current) return;
    confirmingRef.current = true;
    setConfirming(true);
    setConfirmFlash(null);
    try {
      const next = await confirmCampaign(
        campaign.id,
        { name: name.trim(), consentAttested: validation.needsAttestation ? attested : undefined },
        confirmKeyFor(campaign.id),
      );
      try {
        window.sessionStorage.removeItem(CONFIRM_KEY_PREFIX + campaign.id);
      } catch {
        /* ignore */
      }
      onUpdated(next);
    } catch (err) {
      setConfirmFlash({ tone: 'error', text: errorText(err, 'The campaign could not be confirmed.') });
      confirmingRef.current = false;
      setConfirming(false);
    }
  }

  async function discard() {
    if (!window.confirm('Discard this draft? The uploaded file data will be deleted.')) return;
    try {
      await discardCampaignDraft(campaign.id);
      router.push('/adminsrsb/send');
    } catch (err) {
      setConfirmFlash({ tone: 'error', text: errorText(err) });
    }
  }

  return (
    <div className="space-y-4" data-testid="draft-wizard">
      <SectionCard
        title="1 · File and validation"
        subtitle={`${campaign.sourceFileName ?? 'Uploaded file'} · every row is kept and classified; nothing is silently dropped.`}
        actions={
          <ActionBtn tone="secondary" disabled={Boolean(report.busy.validation)} onClick={() => void report.run('validation', () => downloadCampaignValidationReport(campaign.id))}>
            {report.busy.validation ? 'Preparing…' : 'Download validation report'}
          </ActionBtn>
        }
      >
        <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <StatCard label="Total Rows" value={validation.totalRows} hint={validation.emptyRows ? `${validation.emptyRows} blank row(s) ignored` : undefined} />
          <StatCard label="Valid Unique" value={validation.validUnique} />
          <StatCard label="Invalid" value={validation.invalid} />
          <StatCard label="Duplicates" value={validation.duplicates} />
          <StatCard label="Eligible" value={validation.eligible} hint="Will be messaged" />
          <StatCard label="Suppressed" value={validation.suppressed} />
        </div>
        {validation.reasons.length ? (
          <ul className="mt-3 grid gap-1 text-xs sm:grid-cols-2" aria-label="Why rows were excluded">
            {validation.reasons.map((r) => (
              <li key={`${r.status}-${r.reason}`} className="flex justify-between gap-2 rounded bg-[var(--sa-tint)] px-2 py-1">
                <span>
                  {validationLabel(r.status)} · {reasonLabel(r.reason)}
                </span>
                <strong>{formatCount(r.count)}</strong>
              </li>
            ))}
          </ul>
        ) : null}
        <FlashNotice flash={report.flash} />
      </SectionCard>

      <SectionCard title="2 · Map columns" subtitle="Consent is checked centrally against the platform’s records and opt-out list; the file needs no consent column.">
        <div className="grid gap-3 sm:grid-cols-4">
          <label className="text-xs">
            <span className="sa-label block">Phone number column *</span>
            <select value={phoneColumn} onChange={(e) => setPhoneColumn(e.target.value)} className="sa-input w-full px-2 py-1.5 text-sm" data-testid="phone-column">
              <option value="">Choose…</option>
              {columns.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs">
            <span className="sa-label block">Name column</span>
            <select value={nameColumn} onChange={(e) => setNameColumn(e.target.value)} className="sa-input w-full px-2 py-1.5 text-sm">
              <option value="">None</option>
              {columns.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs">
            <span className="sa-label block">Email column (optional)</span>
            <select value={emailColumn} onChange={(e) => setEmailColumn(e.target.value)} className="sa-input w-full px-2 py-1.5 text-sm">
              <option value="">None</option>
              {columns.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs">
            <span className="sa-label block">Default country (ISO)</span>
            <input value={country} maxLength={2} onChange={(e) => setCountry(e.target.value.replace(/[^a-zA-Z]/g, '').toUpperCase())} className="sa-input w-full px-2 py-1.5 text-sm" />
          </label>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button type="button" className="sa-btn" disabled={!phoneColumn || mappingBusy} onClick={() => void saveMapping()}>
            {mappingBusy ? 'Applying…' : 'Apply mapping and re-validate'}
          </button>
          <FlashNotice flash={mappingFlash} />
        </div>
      </SectionCard>

      <SectionCard title="3 · Choose the WhatsApp template" subtitle="Only an approved and activated template can be sent. Pending templates can be selected to prepare a draft.">
        {templates === null ? <p className="sa-muted text-sm">Loading templates…</p> : null}
        <div className="space-y-2" role="radiogroup" aria-label="Template">
          {templates?.map((t) => (
            <label key={t.id} className={`sa-inset flex cursor-pointer items-start gap-3 p-3 ${templateId === t.id ? 'ring-2 ring-[var(--sa-brand)]' : ''}`}>
              <input type="radio" name="template" className="mt-1" checked={templateId === t.id} onChange={() => setTemplateId(t.id)} />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-2">
                  <strong className="[overflow-wrap:anywhere]">{t.displayName || t.name}</strong>
                  <span className="sa-muted text-[11px]">
                    {t.language} · {t.category}
                  </span>
                  <Pill tone={templateStatusTone(t.status)}>{templateStatusLabel(t.status)}</Pill>
                  <Pill tone={t.executable ? 'ok' : 'warn'}>{t.executable ? 'Can send' : 'Cannot send yet'}</Pill>
                </span>
                {!t.executable && t.blockers[0] ? <span className="sa-muted mt-1 block text-xs">{t.blockers[0]}</span> : null}
              </span>
            </label>
          ))}
        </div>

        {selected && selected.bodyVariableCount > 0 ? (
          <div className="mt-4 space-y-3" data-testid="variable-mapping">
            <p className="sa-label">Template variables</p>
            {Array.from({ length: selected.bodyVariableCount }, (_, i) => i + 1).map((i) => {
              const d = drafts[i];
              if (!d) return null;
              const patch = (next: Partial<VariableDraft>) => setEdited({ templateId: selected.id, drafts: { ...drafts, [i]: { ...d, ...next } } });
              return (
                <div key={i} className="grid gap-2 sm:grid-cols-[80px_1fr_1fr_1fr] sm:items-end">
                  <p className="text-sm font-semibold">{`{{${i}}}`}</p>
                  <label className="text-xs">
                    <span className="sa-label block">Value from</span>
                    <select value={d.source} onChange={(e) => patch({ source: e.target.value as VariableSource })} className="sa-input w-full px-2 py-1.5 text-sm">
                      <option value="CANDIDATE_NAME">Name column</option>
                      <option value="COLUMN">Another column</option>
                      <option value="STATIC">Fixed text</option>
                    </select>
                  </label>
                  {d.source === 'COLUMN' ? (
                    <label className="text-xs">
                      <span className="sa-label block">Column</span>
                      <select value={d.column} onChange={(e) => patch({ column: e.target.value })} className="sa-input w-full px-2 py-1.5 text-sm">
                        <option value="">Choose…</option>
                        {columns.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : d.source === 'STATIC' ? (
                    <label className="text-xs">
                      <span className="sa-label block">Text</span>
                      <input value={d.staticValue} onChange={(e) => patch({ staticValue: e.target.value })} className="sa-input w-full px-2 py-1.5 text-sm" />
                    </label>
                  ) : (
                    <span />
                  )}
                  <label className="text-xs">
                    <span className="sa-label block">If blank use</span>
                    <input value={d.fallback} onChange={(e) => patch({ fallback: e.target.value })} placeholder="optional" className="sa-input w-full px-2 py-1.5 text-sm" />
                  </label>
                </div>
              );
            })}
          </div>
        ) : null}
        {selected && selected.bodyVariableCount === 0 && selected.bodyText ? <p className="sa-muted mt-3 text-xs">This template has no variables to map.</p> : null}
        {selected && !selected.bodyText ? (
          <p className="sa-muted mt-3 text-xs">The approved body text has not been loaded yet, so variables cannot be verified until a Super Admin syncs or records it.</p>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button type="button" className="sa-btn" disabled={!selected || templateBusy || !phoneColumn} onClick={() => void saveTemplate()}>
            {templateBusy ? 'Saving…' : templateDirty ? 'Save template and variables' : 'Re-apply template'}
          </button>
          <FlashNotice flash={templateFlash} />
        </div>
      </SectionCard>

      <SectionCard title="4 · Preview" subtitle="Rendered from the template as stored for this campaign and the first eligible row.">
        {!savedTemplateId ? <p className="sa-muted text-sm">Save a template in step 3 to see the preview.</p> : null}
        {savedTemplateId && preview ? <PreviewBubble preview={preview} /> : null}
        <FlashNotice flash={previewFlash} />
      </SectionCard>

      <SectionCard title="5 · Review and confirm" subtitle="Messages are queued only after you press the button below.">
        <div className="grid gap-3 sm:grid-cols-3">
          <StatCard label="Will be messaged" value={validation.eligible} />
          <StatCard label="Excluded" value={validation.invalid + validation.duplicates + validation.suppressed} hint="Invalid, duplicate or suppressed" />
          <StatCard label="Template" value={detail.template ? detail.template.displayName || detail.template.name : 'Not selected'} />
        </div>
        <label className="mt-4 block text-sm">
          <span className="sa-label block">Campaign name *</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} className="sa-input mt-1 w-full max-w-md px-3 py-2 text-sm" data-testid="campaign-name" />
        </label>
        {validation.needsAttestation ? (
          <label className="mt-3 flex items-start gap-2 text-sm font-semibold" data-testid="attestation">
            <input type="checkbox" className="mt-1" checked={attested} onChange={(e) => setAttested(e.target.checked)} />
            <span>
              Some recipients have no consent record on the platform. I confirm I hold their opt-in to receive WhatsApp marketing messages.
            </span>
          </label>
        ) : null}
        <label className="mt-3 flex items-start gap-2 text-sm font-semibold">
          <input type="checkbox" className="mt-1" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} data-testid="confirm-ack" />
          <span>
            I have reviewed the recipients, template and preview. Send this campaign to {formatCount(validation.eligible)} recipient(s).
          </span>
        </label>
        {!gate.ok ? (
          <ul className="sa-muted mt-3 list-disc pl-5 text-xs" data-testid="confirm-blockers">
            {gate.reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        ) : null}
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button type="button" className="sa-btn" disabled={!gate.ok || confirming} onClick={() => void confirm()} data-testid="confirm-send">
            {confirming ? 'Queuing…' : 'Confirm and send'}
          </button>
          <ActionBtn tone="danger" disabled={confirming} onClick={() => void discard()}>
            Discard draft
          </ActionBtn>
        </div>
        <div className="mt-3">
          <FlashNotice flash={confirmFlash} />
        </div>
      </SectionCard>
    </div>
  );
}
