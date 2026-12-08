'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import {
  activateCampaignTemplate,
  addCampaignSuppression,
  deactivateCampaignTemplate,
  getCampaignOperations,
  getCampaignSettings,
  listCampaignSuppressions,
  listCampaignTemplates,
  recoverCampaigns,
  removeCampaignSuppression,
  syncCampaignTemplate,
  updateCampaignSettings,
  updateCampaignTemplate,
  createCampaignTemplate,
} from '@/lib/api';
import {
  campaignStatusLabel,
  campaignStatusTone,
  formatCount,
  formatIst,
  submissionLabel,
  templateStatusLabel,
  templateStatusTone,
  type CampaignOperations,
  type CampaignSettings,
  type CampaignTemplate,
  type SuppressionRow,
} from '@/lib/whatsapp-campaigns';
import { ActionBtn } from '../admin-tab-ui';
import { FlashNotice, Pagination, Pill, SectionCard, errorText, usePolling, type Flash } from './send-ui';

type ToolTab = 'templates' | 'settings' | 'operations' | 'suppressions';

const TABS: Array<{ id: ToolTab; label: string }> = [
  { id: 'templates', label: 'Templates' },
  { id: 'settings', label: 'Messaging settings' },
  { id: 'operations', label: 'Operations' },
  { id: 'suppressions', label: 'Opt-outs / suppression' },
];

/** Super Admin only. The API enforces the role; this component is simply never rendered for anyone else. */
export function SuperAdminTools({ onTemplatesChanged }: { onTemplatesChanged: () => void }) {
  const [tab, setTab] = useState<ToolTab>('templates');
  return (
    <SectionCard title="Super Admin tools" subtitle="Template activation, messaging configuration, monitoring and the central opt-out list.">
      <div className="mb-4 flex flex-wrap gap-1.5" role="tablist" aria-label="Super Admin tools">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`sa-chip min-h-9 px-3 text-[11px] ${tab === t.id ? 'sa-btn' : ''}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'templates' ? <TemplatesPanel onChanged={onTemplatesChanged} /> : null}
      {tab === 'settings' ? <SettingsPanel /> : null}
      {tab === 'operations' ? <OperationsPanel /> : null}
      {tab === 'suppressions' ? <SuppressionsPanel /> : null}
    </SectionCard>
  );
}

// ------------------------------------------------------------------------------------------ templates

const MANUAL_STATUSES = ['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED'] as const;

function TemplatesPanel({ onChanged }: { onChanged: () => void }) {
  const [items, setItems] = useState<CampaignTemplate[] | null>(null);
  const [metaConfigured, setMetaConfigured] = useState(false);
  const [flash, setFlash] = useState<Flash>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [newLanguage, setNewLanguage] = useState('en');

  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    listCampaignTemplates()
      .then((result) => {
        if (cancelled) return;
        setItems(result.items);
        setMetaConfigured(result.metaLookupConfigured);
      })
      .catch((err) => {
        if (!cancelled) setFlash({ tone: 'error', text: errorText(err, 'Could not load templates.') });
      });
    return () => {
      cancelled = true;
    };
  }, [tick]);
  async function run(id: string, task: () => Promise<string | void>) {
    setBusy(id);
    setFlash(null);
    try {
      const message = await task();
      if (message) setFlash({ tone: 'ok', text: message });
      setTick((t) => t + 1);
      onChanged();
    } catch (err) {
      setFlash({ tone: 'error', text: errorText(err) });
    } finally {
      setBusy(null);
    }
  }

  async function addTemplate(e: FormEvent) {
    e.preventDefault();
    await run('new', async () => {
      await createCampaignTemplate({ name: newName.trim(), language: newLanguage.trim() });
      setNewName('');
      return 'Template added as Pending Review. It cannot be used until Meta approves it and it is activated.';
    });
  }

  return (
    <div className="space-y-4">
      <div className="sa-strip--info rounded-md px-3 py-2 text-xs" data-testid="template-lookup-note">
        {metaConfigured
          ? 'Approval is read live from Meta using the server-side WhatsApp configuration. Use “Check status with Meta”, then activate once it shows Approved.'
          : 'Meta lookups are not configured on the server (WHATSAPP_BUSINESS_ACCOUNT_ID). After confirming approval in Meta Business Manager you can record the status and the approved body text here, then activate the template.'}
      </div>
      <FlashNotice flash={flash} />
      {items === null ? <p className="sa-muted text-sm">Loading templates…</p> : null}
      {items?.map((t) => (
        <TemplateCard key={`::::`} template={t} metaConfigured={metaConfigured} busy={busy === t.id} run={(task) => run(t.id, task)} />
      ))}
      <form onSubmit={addTemplate} className="sa-inset flex flex-wrap items-end gap-2 p-3">
        <label className="text-xs">
          <span className="sa-label block">Template name (as in Meta)</span>
          <input value={newName} onChange={(e) => setNewName(e.target.value)} className="sa-input px-2 py-1.5 text-sm" placeholder="template_name" />
        </label>
        <label className="text-xs">
          <span className="sa-label block">Language</span>
          <input value={newLanguage} onChange={(e) => setNewLanguage(e.target.value)} className="sa-input w-24 px-2 py-1.5 text-sm" />
        </label>
        <button type="submit" className="sa-btn" disabled={busy === 'new' || !newName.trim()}>
          Add template
        </button>
      </form>
    </div>
  );
}

function TemplateCard({
  template: t,
  metaConfigured,
  busy,
  run,
}: {
  template: CampaignTemplate;
  metaConfigured: boolean;
  busy: boolean;
  run: (task: () => Promise<string | void>) => Promise<void>;
}) {
  const [body, setBody] = useState(t.bodyText ?? '');
  const [status, setStatus] = useState<string>(t.status === 'UNKNOWN' ? 'PENDING_REVIEW' : t.status);
  const [metaApproved, setMetaApproved] = useState(false);
  const [manualActivate, setManualActivate] = useState(false);

  return (
    <div className="sa-inset space-y-3 p-3" data-testid={`template-${t.name}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="font-semibold [overflow-wrap:anywhere]">{t.displayName || t.name}</p>
          <p className="sa-muted text-[11px]">
            {t.name} · {t.language} · {t.category}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Pill tone={templateStatusTone(t.status)}>{templateStatusLabel(t.status)}</Pill>
          <Pill tone={t.active ? 'ok' : 'neutral'}>{t.active ? 'Active' : 'Not active'}</Pill>
          <Pill tone={t.executable ? 'ok' : 'warn'}>{t.executable ? 'Can send' : 'Cannot send yet'}</Pill>
        </div>
      </div>
      <dl className="grid gap-2 text-xs sm:grid-cols-2">
        <div>
          <dt className="sa-label">Header</dt>
          <dd>{t.headerText || '—'}</dd>
        </div>
        <div>
          <dt className="sa-label">Footer</dt>
          <dd>{t.footerText || '—'}</dd>
        </div>
        <div>
          <dt className="sa-label">Button</dt>
          <dd>{t.ctaLabel ? `${t.ctaLabel} → ${t.ctaUrl ?? '—'}` : '—'}</dd>
        </div>
        <div>
          <dt className="sa-label">Status source · last synced</dt>
          <dd>
            {t.statusSource} · {formatIst(t.lastSyncedAt)}
          </dd>
        </div>
      </dl>
      {t.metaRejectedReason ? <p className="sa-error-text text-xs font-semibold">Meta: {t.metaRejectedReason}</p> : null}
      {t.blockers.length ? (
        <ul className="sa-muted list-disc pl-5 text-xs">
          {t.blockers.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      ) : null}

      {metaConfigured ? (
        <div className="flex flex-wrap gap-2">
          <ActionBtn
            tone="secondary"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const result = await syncCampaignTemplate(t.id);
                return result.synced ? `Meta reports this template as ${result.metaStatus}.` : (result.message ?? 'Could not read the template from Meta.');
              })
            }
          >
            Check status with Meta
          </ActionBtn>
        </div>
      ) : (
        <div className="space-y-2">
          <label className="block text-xs">
            <span className="sa-label block">Approved body text (exactly as submitted to Meta, with {'{{1}}'} placeholders)</span>
            <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={4} maxLength={1024} className="sa-input w-full px-2 py-1.5 text-sm" />
          </label>
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-xs">
              <span className="sa-label block">Status in Meta</span>
              <select value={status} onChange={(e) => setStatus(e.target.value)} className="sa-input px-2 py-1.5 text-sm">
                {MANUAL_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {templateStatusLabel(s)}
                  </option>
                ))}
              </select>
            </label>
            {status === 'APPROVED' && t.status !== 'APPROVED' ? (
              <label className="flex items-center gap-1.5 text-xs font-semibold">
                <input type="checkbox" checked={metaApproved} onChange={(e) => setMetaApproved(e.target.checked)} />
                I confirmed in Meta Business Manager that this template is Approved
              </label>
            ) : null}
            <ActionBtn
              tone="secondary"
              disabled={busy || (status === 'APPROVED' && t.status !== 'APPROVED' && !metaApproved)}
              onClick={() =>
                void run(async () => {
                  const payload: Record<string, unknown> = { bodyText: body.trim() || null };
                  if (status !== t.status) {
                    payload.status = status;
                    if (status === 'APPROVED') payload.confirmApprovedByMeta = metaApproved;
                  }
                  await updateCampaignTemplate(t.id, payload);
                  return 'Template details saved.';
                })
              }
            >
              Save details
            </ActionBtn>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3 border-t border-[var(--sa-tint2)] pt-3">
        {t.active ? (
          <ActionBtn tone="danger" disabled={busy} onClick={() => void run(async () => { await deactivateCampaignTemplate(t.id); return 'Template deactivated. New campaigns cannot use it.'; })}>
            Deactivate
          </ActionBtn>
        ) : (
          <>
            {!metaConfigured ? (
              <label className="flex items-center gap-1.5 text-xs font-semibold">
                <input type="checkbox" checked={manualActivate} onChange={(e) => setManualActivate(e.target.checked)} />
                I confirm this template is approved in Meta and may be used
              </label>
            ) : null}
            <ActionBtn
              disabled={busy || (!metaConfigured && !manualActivate)}
              onClick={() => void run(async () => { await activateCampaignTemplate(t.id, manualActivate); return 'Template activated. Admins can now send campaigns with it.'; })}
            >
              Activate template
            </ActionBtn>
            <span className="sa-muted text-xs">Activation is refused unless the template is Approved.</span>
          </>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------ settings

function SettingsPanel() {
  const [settings, setSettings] = useState<CampaignSettings | null>(null);
  const [flash, setFlash] = useState<Flash>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    getCampaignSettings()
      .then(setSettings)
      .catch((err) => setFlash({ tone: 'error', text: errorText(err, 'Could not load settings.') }));
  }, []);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!settings) return;
    setSaving(true);
    setFlash(null);
    try {
      const next = await updateCampaignSettings({
        enabled: settings.enabled,
        unknownNumberPolicy: settings.unknownNumberPolicy,
        ratePerSecond: Number(settings.ratePerSecond),
        concurrency: Number(settings.concurrency),
        maxAttempts: Number(settings.maxAttempts),
        defaultCountry: settings.defaultCountry,
      });
      setSettings(next);
      setFlash({ tone: 'ok', text: 'Settings saved. Campaigns confirmed from now on use them.' });
    } catch (err) {
      setFlash({ tone: 'error', text: errorText(err) });
    } finally {
      setSaving(false);
    }
  }

  if (!settings) return <FlashNotice flash={flash ?? { tone: 'ok', text: 'Loading settings…' }} />;
  const set = <K extends keyof CampaignSettings>(key: K, value: CampaignSettings[K]) => setSettings({ ...settings, [key]: value });

  return (
    <form onSubmit={save} className="space-y-3">
      <label className="flex items-center gap-2 text-sm font-semibold">
        <input type="checkbox" checked={settings.enabled} onChange={(e) => set('enabled', e.target.checked)} />
        WhatsApp campaigns enabled (switching off stops new sends and pauses the worker)
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-xs">
          <span className="sa-label block">Recipients without a consent record</span>
          <select value={settings.unknownNumberPolicy} onChange={(e) => set('unknownNumberPolicy', e.target.value as CampaignSettings['unknownNumberPolicy'])} className="sa-input w-full px-2 py-1.5 text-sm">
            <option value="REQUIRE_PLATFORM_OPT_IN">Block (require platform opt-in) — recommended</option>
            <option value="ADMIN_ATTESTATION">Allow only with admin attestation at confirmation</option>
          </select>
        </label>
        <label className="text-xs">
          <span className="sa-label block">Default country (ISO, e.g. IN)</span>
          <input value={settings.defaultCountry} maxLength={2} onChange={(e) => set('defaultCountry', e.target.value.toUpperCase())} className="sa-input w-full px-2 py-1.5 text-sm" />
        </label>
        <label className="text-xs">
          <span className="sa-label block">Messages per second (1–80)</span>
          <input type="number" min={1} max={80} value={settings.ratePerSecond} onChange={(e) => set('ratePerSecond', Number(e.target.value))} className="sa-input w-full px-2 py-1.5 text-sm" />
        </label>
        <label className="text-xs">
          <span className="sa-label block">Concurrent sends (1–20)</span>
          <input type="number" min={1} max={20} value={settings.concurrency} onChange={(e) => set('concurrency', Number(e.target.value))} className="sa-input w-full px-2 py-1.5 text-sm" />
        </label>
        <label className="text-xs">
          <span className="sa-label block">Maximum attempts per recipient (1–10)</span>
          <input type="number" min={1} max={10} value={settings.maxAttempts} onChange={(e) => set('maxAttempts', Number(e.target.value))} className="sa-input w-full px-2 py-1.5 text-sm" />
        </label>
      </div>
      <p className="sa-muted text-xs">Access tokens and other credentials are never shown here; they stay in the server configuration.</p>
      <div className="flex items-center gap-3">
        <button type="submit" className="sa-btn" disabled={saving}>
          {saving ? 'Saving…' : 'Save settings'}
        </button>
      </div>
      <FlashNotice flash={flash} />
    </form>
  );
}

// ------------------------------------------------------------------------------------------ operations

function OperationsPanel() {
  const [data, setData] = useState<CampaignOperations | null>(null);
  const [flash, setFlash] = useState<Flash>(null);
  const [busy, setBusy] = useState(false);

  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    getCampaignOperations()
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch((err) => {
        if (!cancelled) setFlash({ tone: 'error', text: errorText(err, 'Could not load operations data.') });
      });
    return () => {
      cancelled = true;
    };
  }, [tick]);
  usePolling(() => setTick((t) => t + 1), 15000);
  async function recover() {
    setBusy(true);
    setFlash(null);
    try {
      await recoverCampaigns();
      setFlash({ tone: 'ok', text: 'Recovery pass started. Stalled campaigns are being picked up again.' });
      setTick((t) => t + 1);
    } catch (err) {
      setFlash({ tone: 'error', text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  if (!data) return <FlashNotice flash={flash ?? { tone: 'ok', text: 'Loading operations data…' }} />;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs">
          Possibly stalled campaigns (no activity for 10+ minutes): <strong>{formatCount(data.possiblyStalledCampaigns)}</strong>
        </p>
        <ActionBtn tone="secondary" disabled={busy} onClick={() => void recover()}>
          {busy ? 'Running…' : 'Run recovery now'}
        </ActionBtn>
      </div>
      <FlashNotice flash={flash} />
      <div className="grid gap-3 md:grid-cols-3">
        <div className="sa-inset p-3">
          <p className="sa-label mb-1">Queue depth (active campaigns)</p>
          {data.queueDepth.length === 0 ? <p className="sa-muted text-xs">Nothing queued.</p> : null}
          {data.queueDepth.map((q) => (
            <p key={q.submissionStatus} className="flex justify-between text-xs">
              <span>{submissionLabel(q.submissionStatus)}</span>
              <strong>{formatCount(q.count)}</strong>
            </p>
          ))}
        </div>
        <div className="sa-inset p-3">
          <p className="sa-label mb-1">Failures, last 24 hours</p>
          {data.failuresLast24h.length === 0 ? <p className="sa-muted text-xs">No failures.</p> : null}
          {data.failuresLast24h.map((f) => (
            <p key={f.code ?? 'none'} className="flex justify-between text-xs">
              <span>{f.code ?? 'No code'}</span>
              <strong>{formatCount(f.count)}</strong>
            </p>
          ))}
        </div>
        <div className="sa-inset p-3">
          <p className="sa-label mb-1">Campaigns by status</p>
          {data.campaignsByStatus.map((s) => (
            <p key={s.status} className="flex justify-between text-xs">
              <span>{campaignStatusLabel(s.status)}</span>
              <strong>{formatCount(s.count)}</strong>
            </p>
          ))}
        </div>
      </div>
      <div className="sa-card overflow-x-auto">
        <table className="sa-table min-w-full text-left text-sm">
          <thead>
            <tr>
              <th className="px-3 py-2">Active campaign</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">By</th>
              <th className="px-3 py-2 text-right">Progress</th>
              <th className="px-3 py-2">Note</th>
            </tr>
          </thead>
          <tbody>
            {data.activeCampaigns.length === 0 ? (
              <tr>
                <td colSpan={5} className="sa-muted px-3 py-4 text-center text-xs">
                  No campaigns are queued, sending or paused.
                </td>
              </tr>
            ) : null}
            {data.activeCampaigns.map((c) => (
              <tr key={c.id}>
                <td className="px-3 py-2">
                  <Link href={`/adminsrsb/send/${c.id}`} className="font-semibold hover:underline">
                    {c.name || c.code}
                  </Link>
                </td>
                <td className="px-3 py-2">
                  <Pill tone={campaignStatusTone(c.status)}>{campaignStatusLabel(c.status)}</Pill>
                </td>
                <td className="px-3 py-2 text-xs">{c.createdBy.label ?? '—'}</td>
                <td className="px-3 py-2 text-right">{c.progressPercent}%</td>
                <td className="sa-muted px-3 py-2 text-xs">{c.pausedReason || c.lastError || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------ suppressions

function SuppressionsPanel() {
  const [items, setItems] = useState<SuppressionRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [phone, setPhone] = useState('');
  const [note, setNote] = useState('');
  const [flash, setFlash] = useState<Flash>(null);
  const [busy, setBusy] = useState(false);

  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    listCampaignSuppressions({ search: search || undefined, page, pageSize: 25 })
      .then((result) => {
        if (cancelled) return;
        setItems(result.items);
        setTotal(result.total);
      })
      .catch((err) => {
        if (!cancelled) setFlash({ tone: 'error', text: errorText(err, 'Could not load the opt-out list.') });
      });
    return () => {
      cancelled = true;
    };
  }, [search, page, tick]);
  async function add(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFlash(null);
    try {
      await addCampaignSuppression(phone.trim(), note.trim());
      setPhone('');
      setNote('');
      setFlash({ tone: 'ok', text: 'Number added. It will be excluded from every future campaign.' });
      setTick((t) => t + 1);
    } catch (err) {
      setFlash({ tone: 'error', text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  async function remove(row: SuppressionRow) {
    if (!window.confirm(`Remove ${row.phoneE164} from the opt-out list? Only do this if the person has asked to receive messages again.`)) return;
    setBusy(true);
    try {
      await removeCampaignSuppression(row.id);
      setTick((t) => t + 1);
    } catch (err) {
      setFlash({ tone: 'error', text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <p className="sa-muted text-xs">
        Numbers here are never messaged by any campaign. People who reply STOP (or similar) are added automatically.
      </p>
      <form onSubmit={add} className="flex flex-wrap items-end gap-2">
        <label className="text-xs">
          <span className="sa-label block">Phone (with country code)</span>
          <input value={phone} onChange={(e) => setPhone(e.target.value)} className="sa-input px-2 py-1.5 text-sm" placeholder="+91…" />
        </label>
        <label className="min-w-[180px] flex-1 text-xs">
          <span className="sa-label block">Note (optional)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} className="sa-input w-full px-2 py-1.5 text-sm" />
        </label>
        <button type="submit" className="sa-btn" disabled={busy || !phone.trim()}>
          Add to opt-out list
        </button>
      </form>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setPage(1);
          setSearch(searchInput.trim());
        }}
        className="flex gap-2"
      >
        <input value={searchInput} onChange={(e) => setSearchInput(e.target.value)} placeholder="Search number" aria-label="Search opt-out list" className="sa-input flex-1 px-3 py-2 text-sm" />
        <button type="submit" className="sa-btn sa-btn--line">
          Search
        </button>
      </form>
      <FlashNotice flash={flash} />
      <div className="sa-card overflow-x-auto">
        <table className="sa-table min-w-full text-left text-sm">
          <thead>
            <tr>
              <th className="px-3 py-2">Phone</th>
              <th className="px-3 py-2">Reason</th>
              <th className="px-3 py-2">Source</th>
              <th className="px-3 py-2">Added</th>
              <th className="px-3 py-2">Note</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr>
                <td colSpan={6} className="sa-muted px-3 py-4 text-center text-xs">
                  No numbers on the opt-out list.
                </td>
              </tr>
            ) : null}
            {items.map((row) => (
              <tr key={row.id}>
                <td className="px-3 py-2 font-mono text-xs">{row.phoneE164}</td>
                <td className="px-3 py-2 text-xs">{row.reason}</td>
                <td className="px-3 py-2 text-xs">{row.source}</td>
                <td className="px-3 py-2 text-xs">{formatIst(row.createdAt)}</td>
                <td className="sa-muted px-3 py-2 text-xs">{row.note || '—'}</td>
                <td className="px-3 py-2">
                  <ActionBtn tone="secondary" disabled={busy} onClick={() => void remove(row)}>
                    Remove
                  </ActionBtn>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pagination page={page} pageSize={25} total={total} onPage={setPage} />
    </div>
  );
}
