'use client';

import { Fragment, useEffect, useState, type FormEvent } from 'react';
import {
  campaignAction,
  downloadCampaignReport,
  downloadCampaignValidationReport,
  getRecipientEvents,
  listCampaignRecipients,
} from '@/lib/api';
import {
  EXPORT_OPTIONS,
  RECIPIENT_FILTER_OPTIONS,
  availableActions,
  campaignStatusLabel,
  campaignStatusTone,
  deliveryLabel,
  deliveryTone,
  formatCount,
  formatIst,
  reasonLabel,
  submissionLabel,
  submissionProgress,
  validationLabel,
  validationTone,
  type CampaignDetail,
  type CampaignExportKind,
  type RecipientEvent,
  type RecipientListResult,
  type RecipientRow,
} from '@/lib/whatsapp-campaigns';
import { ActionBtn } from '../admin-tab-ui';
import { FlashNotice, Pagination, Pill, ProgressBar, SectionCard, StatCard, errorText, useReportDownload, type Flash } from './send-ui';

const PAGE_SIZE = 25;

function RecipientEvents({ campaignId, recipientId }: { campaignId: string; recipientId: string }) {
  const [events, setEvents] = useState<RecipientEvent[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    getRecipientEvents(campaignId, recipientId)
      .then((r) => setEvents(r.items))
      .catch((err) => setError(errorText(err, 'Could not load events.')));
  }, [campaignId, recipientId]);
  if (error) return <p className="sa-error-text text-xs">{error}</p>;
  if (!events) return <p className="sa-muted text-xs">Loading events…</p>;
  if (events.length === 0) return <p className="sa-muted text-xs">No WhatsApp status events have been received for this message yet.</p>;
  return (
    <ul className="space-y-1 text-xs">
      {events.map((e) => (
        <li key={e.id}>
          <strong>{e.eventType}</strong> · reported {formatIst(e.eventTimestamp)} · received {formatIst(e.receivedAt)}
          {e.errorCode ? ` · error ${e.errorCode}${e.errorMessage ? `: ${e.errorMessage}` : ''}` : ''}
        </li>
      ))}
    </ul>
  );
}

export function CampaignProgress({
  detail,
  lastUpdated,
  onRefresh,
}: {
  detail: CampaignDetail;
  lastUpdated: Date | null;
  onRefresh: () => void;
}) {
  const { campaign, validation } = detail;
  const stats = campaign.stats;
  const progress = submissionProgress(stats);
  const actions = availableActions(campaign);
  const [flash, setFlash] = useState<Flash>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const report = useReportDownload();
  const [exportKind, setExportKind] = useState<CampaignExportKind>('complete');

  // ---- recipient report
  const [filter, setFilter] = useState('all');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [loadedRows, setLoadedRows] = useState<{ key: string; result: RecipientListResult } | null>(null);
  const [rowsError, setRowsError] = useState('');
  const [openRow, setOpenRow] = useState<string | null>(null);

  // Re-queries whenever a filter, the page, or the polled campaign numbers change (so new receipts show up).
  const statsSignature = `${stats.submitted}-${stats.sent}-${stats.delivered}-${stats.read}-${stats.failed}-${stats.uncertain}-${campaign.status}`;
  const requestKey = `${campaign.id}|${filter}|${search}|${page}`;
  useEffect(() => {
    let cancelled = false;
    listCampaignRecipients(campaign.id, { filter, search: search || undefined, page, pageSize: PAGE_SIZE })
      .then((result) => {
        if (cancelled) return;
        setLoadedRows({ key: requestKey, result });
        setRowsError('');
      })
      .catch((err) => {
        if (!cancelled) setRowsError(errorText(err, 'Could not load recipients.'));
      });
    return () => {
      cancelled = true;
    };
  }, [campaign.id, filter, search, page, requestKey, statsSignature]);
  const rows = loadedRows?.result ?? null;
  const rowsLoading = !rowsError && loadedRows?.key !== requestKey;
  async function runAction(action: 'pause' | 'resume' | 'cancel' | 'requeue-uncertain') {
    if (action === 'cancel' && !window.confirm('Cancel this campaign? Messages not yet submitted will not be sent.')) return;
    if (
      action === 'requeue-uncertain' &&
      !window.confirm(
        `${formatCount(stats.uncertain)} message(s) have an unknown outcome: WhatsApp may already have delivered them. Re-sending can deliver a duplicate message. Re-queue them anyway?`,
      )
    )
      return;
    setActionBusy(true);
    setFlash(null);
    try {
      await campaignAction(campaign.id, action);
      setFlash({ tone: 'ok', text: action === 'pause' ? 'Campaign paused.' : action === 'resume' ? 'Campaign resumed.' : action === 'cancel' ? 'Campaign cancelled.' : 'Re-queued for sending.' });
      onRefresh();
    } catch (err) {
      setFlash({ tone: 'error', text: errorText(err) });
    } finally {
      setActionBusy(false);
    }
  }

  function submitSearch(e: FormEvent) {
    e.preventDefault();
    setPage(1);
    setSearch(searchInput.trim());
  }

  const total = rows?.pagination.total ?? 0;

  return (
    <div className="space-y-4" data-testid="campaign-progress">
      <SectionCard
        title={campaign.name || campaign.code}
        subtitle={`${campaign.code} · ${campaign.template?.name ?? 'No template'} · by ${campaign.createdBy.label ?? 'unknown'} · created ${formatIst(campaign.createdAt)}`}
        actions={
          <>
            <Pill tone={campaignStatusTone(campaign.status)}>{campaignStatusLabel(campaign.status)}</Pill>
            {actions.includes('pause') ? (
              <ActionBtn tone="secondary" disabled={actionBusy} onClick={() => void runAction('pause')}>
                Pause
              </ActionBtn>
            ) : null}
            {actions.includes('resume') ? (
              <ActionBtn disabled={actionBusy} onClick={() => void runAction('resume')}>
                Resume
              </ActionBtn>
            ) : null}
            {actions.includes('cancel') ? (
              <ActionBtn tone="danger" disabled={actionBusy} onClick={() => void runAction('cancel')}>
                Cancel campaign
              </ActionBtn>
            ) : null}
          </>
        }
      >
        {campaign.status === 'PAUSED' && (campaign.pausedReason || campaign.lastError) ? (
          <div className="sa-notice sa-notice--error mb-3 px-4 py-3 text-sm font-semibold" role="alert">
            Paused: {campaign.pausedReason || campaign.lastError}
          </div>
        ) : null}
        <FlashNotice flash={flash} />
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
            <span className="font-semibold">
              Processed: {formatCount(progress.done)} of {formatCount(progress.total)} ({progress.percent}%) · accepted by WhatsApp: {formatCount(stats.submitted)}
              {stats.skipped > 0 ? ` · not sent (cancelled): ${formatCount(stats.skipped)}` : ''}
            </span>
            <span className="sa-muted text-xs">
              {lastUpdated ? `Updated ${lastUpdated.toLocaleTimeString('en-IN')}` : ''}
              {campaign.status === 'QUEUED' || campaign.status === 'PROCESSING' ? ' · updates automatically' : ''}
            </span>
          </div>
          <ProgressBar value={progress.percent} label="Submission progress" />
          <p className="sa-muted text-xs">
            “Submitted” means WhatsApp’s API accepted the message. Delivery and read status come later from WhatsApp’s own receipts.
          </p>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <StatCard label="Recipients" value={stats.recipients} />
          <StatCard label="Queued" value={stats.queued + stats.processing} />
          <StatCard label="Submitted" value={stats.submitted} />
          <StatCard label="Sent" value={stats.sent} />
          <StatCard label="Delivered" value={stats.delivered} />
          <StatCard label="Read" value={stats.read} />
          <StatCard label="Failed" value={stats.failed} />
          <StatCard label="Pending" value={stats.pending} />
          <StatCard label="Invalid / Duplicate" value={`${formatCount(validation.invalid)} / ${formatCount(validation.duplicates)}`} />
          <StatCard label="Suppressed" value={validation.suppressed} />
        </div>
        {stats.uncertain > 0 ? (
          <div className="sa-notice mt-4 flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm" role="status">
            <span>
              <strong>{formatCount(stats.uncertain)}</strong> message(s) have an unknown outcome (the connection dropped while sending). They are not retried automatically, to avoid sending duplicates; delivery receipts may still resolve them.
            </span>
            {actions.includes('requeue-uncertain') ? (
              <ActionBtn tone="danger" disabled={actionBusy} onClick={() => void runAction('requeue-uncertain')}>
                Re-queue anyway
              </ActionBtn>
            ) : null}
          </div>
        ) : null}
      </SectionCard>

      <SectionCard
        title="Recipient report"
        subtitle="One row per uploaded row. Phone numbers are shown exactly as they will be messaged."
        actions={
          <>
            <select value={exportKind} onChange={(e) => setExportKind(e.target.value as CampaignExportKind)} aria-label="Report type" className="sa-input px-2 py-1.5 text-sm">
              {EXPORT_OPTIONS.map((o) => (
                <option key={o.kind} value={o.kind}>
                  {o.label}
                </option>
              ))}
            </select>
            <ActionBtn disabled={Boolean(report.busy.export)} onClick={() => void report.run('export', () => downloadCampaignReport(campaign.id, exportKind))}>
              {report.busy.export ? 'Preparing…' : 'Download Excel'}
            </ActionBtn>
            <ActionBtn tone="secondary" disabled={Boolean(report.busy.validation)} onClick={() => void report.run('validation', () => downloadCampaignValidationReport(campaign.id))}>
              Validation report
            </ActionBtn>
          </>
        }
      >
        <FlashNotice flash={report.flash} />
        <form onSubmit={submitSearch} className="mb-3 mt-1 flex flex-wrap items-center gap-2">
          <input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search name, phone or message ID"
            aria-label="Search recipients"
            className="sa-input min-w-[220px] flex-1 px-3 py-2 text-sm"
          />
          <select
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Filter recipients"
            className="sa-input px-3 py-2 text-sm"
          >
            {RECIPIENT_FILTER_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          <button type="submit" className="sa-btn">
            Search
          </button>
        </form>
        {rowsError ? <FlashNotice flash={{ tone: 'error', text: rowsError }} /> : null}
        <div className="sa-card overflow-x-auto">
          <table className="sa-table sa-table--brand min-w-[1500px] text-left text-xs" data-testid="recipient-table">
            <thead>
              <tr>
                <th className="px-2 py-2">Campaign ID</th>
                <th className="px-2 py-2">Campaign Name</th>
                <th className="px-2 py-2">Template</th>
                <th className="px-2 py-2">Candidate</th>
                <th className="px-2 py-2">Phone</th>
                <th className="px-2 py-2">Validation</th>
                <th className="px-2 py-2">API Submission</th>
                <th className="px-2 py-2">Actual Message Status</th>
                <th className="px-2 py-2">Meta Message ID</th>
                <th className="px-2 py-2">Failure Reason</th>
                <th className="px-2 py-2">Created</th>
                <th className="px-2 py-2">Submitted</th>
                <th className="px-2 py-2">Sent</th>
                <th className="px-2 py-2">Delivered</th>
                <th className="px-2 py-2">Read</th>
                <th className="px-2 py-2" />
              </tr>
            </thead>
            <tbody>
              {rowsLoading && !rows ? (
                <tr>
                  <td colSpan={16} className="sa-muted px-3 py-6 text-center">
                    Loading recipients…
                  </td>
                </tr>
              ) : null}
              {rows && rows.items.length === 0 ? (
                <tr>
                  <td colSpan={16} className="sa-muted px-3 py-6 text-center">
                    No recipients match these filters.
                  </td>
                </tr>
              ) : null}
              {rows?.items.map((r) => (
                <RecipientTableRow key={r.id} row={r} open={openRow === r.id} onToggle={() => setOpenRow(openRow === r.id ? null : r.id)} campaignId={campaign.id} />
              ))}
            </tbody>
          </table>
        </div>
        <Pagination page={page} pageSize={PAGE_SIZE} total={total} onPage={setPage} disabled={rowsLoading} />
      </SectionCard>
    </div>
  );
}

function RecipientTableRow({ row: r, open, onToggle, campaignId }: { row: RecipientRow; open: boolean; onToggle: () => void; campaignId: string }) {
  const isValid = r.validationStatus === 'VALID';
  return (
    <Fragment>
      <tr className="sa-row-hover align-top">
        <td className="px-2 py-2">{r.campaignCode}</td>
        <td className="px-2 py-2">{r.campaignName ?? '—'}</td>
        <td className="px-2 py-2">{r.templateName ?? '—'}</td>
        <td className="px-2 py-2">{r.candidateName ?? '—'}</td>
        <td className="px-2 py-2 font-mono">{r.phone ?? '—'}</td>
        <td className="px-2 py-2">
          <Pill tone={validationTone(r.validationStatus)}>{validationLabel(r.validationStatus)}</Pill>
          {!isValid && r.validationReason ? <p className="sa-muted mt-0.5 text-[11px]">{reasonLabel(r.validationReason)}</p> : null}
        </td>
        <td className="px-2 py-2">{isValid ? submissionLabel(r.submissionStatus) : '—'}</td>
        <td className="px-2 py-2">{isValid ? <Pill tone={deliveryTone(r.deliveryStatus)}>{deliveryLabel(r.deliveryStatus)}</Pill> : '—'}</td>
        <td className="px-2 py-2 font-mono text-[11px] [overflow-wrap:anywhere]">{r.metaMessageId ?? '—'}</td>
        <td className="px-2 py-2">{r.failureReason ?? (r.failureCode ? `Code ${r.failureCode}` : '—')}</td>
        <td className="px-2 py-2">{formatIst(r.createdAt)}</td>
        <td className="px-2 py-2">{formatIst(r.submittedAt)}</td>
        <td className="px-2 py-2">{formatIst(r.sentAt)}</td>
        <td className="px-2 py-2">{formatIst(r.deliveredAt)}</td>
        <td className="px-2 py-2">{formatIst(r.readAt)}</td>
        <td className="px-2 py-2">
          {isValid ? (
            <button type="button" className="sa-act sa-act--line" aria-expanded={open} onClick={onToggle}>
              {open ? 'Hide' : 'Events'}
            </button>
          ) : null}
        </td>
      </tr>
      {open ? (
        <tr>
          <td colSpan={16} className="bg-[var(--sa-tint)] px-4 py-3">
            <RecipientEvents campaignId={campaignId} recipientId={r.id} />
          </td>
        </tr>
      ) : null}
    </Fragment>
  );
}
