'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  campaignAction,
  discardCampaignDraft,
  downloadCampaignReport,
  downloadFilteredCampaignReport,
  listCampaigns,
} from '@/lib/api';
import {
  HISTORY_STATUS_OPTIONS,
  availableActions,
  campaignStatusLabel,
  campaignStatusTone,
  dateFilterError,
  dateFilterParams,
  formatCount,
  formatIst,
  isCampaignActive,
  type CampaignListResult,
  type CampaignSummary,
  type DateFilter,
} from '@/lib/whatsapp-campaigns';
import { ActionBtn } from '../admin-tab-ui';
import { FlashNotice, Pagination, Pill, SectionCard, errorText, useReportDownload, usePolling, type Flash } from './send-ui';

const PAGE_SIZE = 20;

export function CampaignHistory({
  dateFilter,
  superAdmin,
  mine,
  refreshKey,
  onChanged,
}: {
  dateFilter: DateFilter;
  superAdmin: boolean;
  mine: boolean;
  refreshKey: number;
  onChanged: () => void;
}) {
  const [status, setStatus] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [loaded, setLoaded] = useState<{ key: string; result: CampaignListResult } | null>(null);
  const [loadError, setLoadError] = useState('');
  const [tick, setTick] = useState(0);
  const [flash, setFlash] = useState<Flash>(null);
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  const download = useReportDownload();

  const dateError = dateFilterError(dateFilter);
  const filters = useCallback(
    () => ({ ...dateFilterParams(dateFilter), status: status || undefined, search: search || undefined, mine: superAdmin ? mine : undefined }),
    [dateFilter, status, search, mine, superAdmin],
  );

  // The page number belongs to the filter set it was chosen for; any filter change falls back to page 1.
  const filterKey = JSON.stringify([dateFilter, status, search, mine]);
  const [pageState, setPageState] = useState({ key: filterKey, page: 1 });
  const page = pageState.key === filterKey ? pageState.page : 1;
  const setPage = (next: number) => setPageState({ key: filterKey, page: next });
  const requestKey = `${filterKey}|${page}`;

  useEffect(() => {
    if (dateError) return undefined;
    let cancelled = false;
    listCampaigns({ ...filters(), page, pageSize: PAGE_SIZE })
      .then((result) => {
        if (cancelled) return;
        setLoaded({ key: requestKey, result });
        setLoadError('');
      })
      .catch((err) => {
        if (!cancelled) setLoadError(`Could not load campaigns. ${errorText(err, '')}`.trim());
      });
    return () => {
      cancelled = true;
    };
  }, [dateError, filters, page, requestKey, refreshKey, tick]);

  const data = loaded?.result ?? null;
  const loading = !loadError && loaded?.key !== requestKey && !dateError;

  const anyActive = Boolean(data?.items.some((c) => isCampaignActive(c.status)));
  usePolling(() => setTick((t) => t + 1), anyActive ? 5000 : null);
  function submitSearch(e: FormEvent) {
    e.preventDefault();
    setSearch(searchInput.trim());
  }

  async function act(campaign: CampaignSummary, action: 'pause' | 'resume' | 'cancel' | 'discard') {
    if (action === 'cancel' && !window.confirm(`Cancel "${campaign.name || campaign.code}"? Messages not yet submitted will not be sent.`)) return;
    if (action === 'discard' && !window.confirm('Discard this draft? The uploaded file data will be deleted.')) return;
    setRowBusy(campaign.id);
    setFlash(null);
    try {
      if (action === 'discard') await discardCampaignDraft(campaign.id);
      else await campaignAction(campaign.id, action);
      setFlash({ tone: 'ok', text: action === 'discard' ? 'Draft discarded.' : `Campaign ${action === 'pause' ? 'paused' : action === 'resume' ? 'resumed' : 'cancelled'}.` });
      setTick((t) => t + 1);
      onChanged();
    } catch (err) {
      setFlash({ tone: 'error', text: errorText(err) });
    } finally {
      setRowBusy(null);
    }
  }

  const total = data?.pagination.total ?? 0;

  return (
    <SectionCard
      title="Campaign history"
      subtitle={superAdmin ? 'All admins’ campaigns in the selected period.' : 'Your campaigns in the selected period.'}
      actions={
        <ActionBtn
          tone="secondary"
          disabled={Boolean(download.busy.filtered) || Boolean(dateError) || total === 0}
          onClick={() => void download.run('filtered', () => downloadFilteredCampaignReport(filters()))}
        >
          {download.busy.filtered ? 'Preparing…' : 'Download Filtered Report'}
        </ActionBtn>
      }
    >
      <form onSubmit={submitSearch} className="mb-3 flex flex-wrap items-center gap-2">
        <input
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          placeholder="Search campaign name, code or template"
          aria-label="Search campaigns"
          className="sa-input min-w-[220px] flex-1 px-3 py-2 text-sm"
        />
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          aria-label="Filter by status"
          className="sa-input px-3 py-2 text-sm"
        >
          {HISTORY_STATUS_OPTIONS.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
        <button type="submit" className="sa-btn">
          Search
        </button>
      </form>

      <FlashNotice flash={flash} />
      {loadError ? <FlashNotice flash={{ tone: 'error', text: loadError }} /> : null}
      <FlashNotice flash={download.flash} />

      <div className="sa-card mt-3 overflow-x-auto">
        <table className="sa-table sa-table--brand min-w-full text-left text-sm" data-testid="campaign-history-table">
          <thead>
            <tr>
              <th className="px-3 py-2">Campaign</th>
              <th className="px-3 py-2">Template</th>
              <th className="px-3 py-2">Created</th>
              {superAdmin ? <th className="px-3 py-2">By</th> : null}
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2 text-right">Recipients</th>
              <th className="px-3 py-2 text-right">Submitted</th>
              <th className="px-3 py-2 text-right">Delivered</th>
              <th className="px-3 py-2 text-right">Read</th>
              <th className="px-3 py-2 text-right">Failed</th>
              <th className="px-3 py-2">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading && !data ? (
              <tr>
                <td className="sa-muted px-3 py-6 text-center" colSpan={superAdmin ? 11 : 10}>
                  Loading campaigns…
                </td>
              </tr>
            ) : null}
            {data && data.items.length === 0 ? (
              <tr>
                <td className="sa-muted px-3 py-6 text-center" colSpan={superAdmin ? 11 : 10}>
                  No campaigns match these filters.
                </td>
              </tr>
            ) : null}
            {data?.items.map((c) => {
              const actions = availableActions(c).filter((a) => a !== 'requeue-uncertain');
              const busy = rowBusy === c.id;
              return (
                <tr key={c.id} className="sa-row-hover">
                  <td className="px-3 py-2.5">
                    <Link href={`/adminsrsb/send/${c.id}`} className="font-semibold underline-offset-2 hover:underline">
                      {c.name || 'Untitled draft'}
                    </Link>
                    <p className="sa-muted text-[11px]">{c.code}</p>
                  </td>
                  <td className="px-3 py-2.5 text-xs">{c.template?.name ?? '—'}</td>
                  <td className="px-3 py-2.5 text-xs">{formatIst(c.createdAt)}</td>
                  {superAdmin ? <td className="px-3 py-2.5 text-xs">{c.createdBy.label ?? '—'}</td> : null}
                  <td className="px-3 py-2.5">
                    <Pill tone={campaignStatusTone(c.status)}>{campaignStatusLabel(c.status)}</Pill>
                  </td>
                  <td className="px-3 py-2.5 text-right">{formatCount(c.stats.recipients)}</td>
                  <td className="px-3 py-2.5 text-right">{formatCount(c.stats.submitted)}</td>
                  <td className="px-3 py-2.5 text-right">{formatCount(c.stats.delivered)}</td>
                  <td className="px-3 py-2.5 text-right">{formatCount(c.stats.read)}</td>
                  <td className="px-3 py-2.5 text-right">{formatCount(c.stats.failed)}</td>
                  <td className="px-3 py-2.5">
                    <div className="flex flex-wrap gap-1.5">
                      <Link href={`/adminsrsb/send/${c.id}`} className="sa-act sa-act--line">
                        {c.status === 'DRAFT' ? 'Continue' : 'View'}
                      </Link>
                      {c.status !== 'DRAFT' ? (
                        <ActionBtn
                          tone="secondary"
                          disabled={Boolean(download.busy[`row-${c.id}`])}
                          onClick={() => void download.run(`row-${c.id}`, () => downloadCampaignReport(c.id, 'complete'))}
                        >
                          {download.busy[`row-${c.id}`] ? 'Preparing…' : 'Report'}
                        </ActionBtn>
                      ) : null}
                      {actions.map((a) => (
                        <ActionBtn key={a} tone={a === 'cancel' || a === 'discard' ? 'danger' : 'secondary'} disabled={busy} onClick={() => void act(c, a as 'pause' | 'resume' | 'cancel' | 'discard')}>
                          {a === 'pause' ? 'Pause' : a === 'resume' ? 'Resume' : a === 'cancel' ? 'Cancel' : 'Discard'}
                        </ActionBtn>
                      ))}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Pagination page={page} pageSize={PAGE_SIZE} total={total} onPage={setPage} disabled={loading} />
    </SectionCard>
  );
}
