'use client';

import { useCallback, useEffect, useState } from 'react';
import { getCampaignConfig, getCampaignOverview, listCampaignTemplates } from '@/lib/api';
import {
  DEFAULT_DATE_FILTER,
  dateFilterError,
  dateFilterParams,
  templateStatusLabel,
  type CampaignConfig,
  type CampaignOverview,
  type CampaignTemplate,
  type DateFilter,
} from '@/lib/whatsapp-campaigns';
import { ModuleBanner } from '../admin-tab-ui';
import { SuperAdminShell } from '../SuperAdminShell';
import { ActivityChart } from './ActivityChart';
import { CampaignHistory } from './CampaignHistory';
import { SuperAdminTools } from './SuperAdminTools';
import { UploadCard } from './UploadCard';
import { DateRangeBar, FlashNotice, SectionCard, StatCard, errorText, useSendAccess, type Flash } from './send-ui';

/** Banner that tells the admin, from the persisted template state, whether sending is possible right now. */
function TemplateStateBanner({ templates }: { templates: CampaignTemplate[] | null }) {
  if (!templates) return null;
  if (templates.length === 0) {
    return <FlashNotice flash={{ tone: 'error', text: 'No WhatsApp template is configured yet. A Super Admin must add one before campaigns can be sent.' }} />;
  }
  const ready = templates.filter((t) => t.executable);
  if (ready.length > 0) {
    return (
      <div className="sa-notice px-4 py-3 text-sm font-semibold" data-testid="template-banner">
        Ready to send with: {ready.map((t) => t.displayName || t.name).join(', ')}.
      </div>
    );
  }
  const first = templates[0]!;
  return (
    <div className="sa-notice sa-notice--error px-4 py-3 text-sm font-semibold" role="status" data-testid="template-banner">
      Sending is blocked: “{first.displayName || first.name}” is {templateStatusLabel(first.status).toLowerCase()}
      {first.status === 'APPROVED' && !first.active ? ' but not activated yet' : ''}. You can upload and prepare campaigns now; they can be sent once the template is approved and activated by a Super Admin.
    </div>
  );
}

export function SendHome() {
  const access = useSendAccess();
  const [config, setConfig] = useState<CampaignConfig | null>(null);
  const [templates, setTemplates] = useState<CampaignTemplate[] | null>(null);
  const [dateFilter, setDateFilter] = useState<DateFilter>(DEFAULT_DATE_FILTER);
  const [mine, setMine] = useState(false);
  const [loadedOverview, setLoadedOverview] = useState<{ key: string; result: CampaignOverview } | null>(null);
  const [flash, setFlash] = useState<Flash>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const loadTemplates = useCallback(() => {
    listCampaignTemplates()
      .then((r) => setTemplates(r.items))
      .catch(() => setTemplates(null));
  }, []);

  useEffect(() => {
    if (!access.ready) return;
    getCampaignConfig()
      .then(setConfig)
      .catch((err) => setFlash({ tone: 'error', text: errorText(err, 'Could not load campaign settings.') }));
    loadTemplates();
  }, [access.ready, loadTemplates]);

  const filterError = dateFilterError(dateFilter);
  const overviewKey = JSON.stringify([dateFilter, mine, refreshKey]);
  useEffect(() => {
    if (!access.ready || filterError) return undefined;
    let cancelled = false;
    getCampaignOverview({ ...dateFilterParams(dateFilter), mine: access.superAdmin ? mine : undefined })
      .then((result) => {
        if (!cancelled) setLoadedOverview({ key: overviewKey, result });
      })
      .catch((err) => {
        if (!cancelled) setFlash({ tone: 'error', text: errorText(err, 'Could not load the overview.') });
      });
    return () => {
      cancelled = true;
    };
  }, [access.ready, access.superAdmin, dateFilter, mine, filterError, overviewKey]);
  const overview = loadedOverview?.result ?? null;
  const overviewLoading = !filterError && loadedOverview?.key !== overviewKey;
  if (!access.ready) {
    return <main className="flex min-h-screen items-center justify-center bg-[#f4f7f6] text-sm text-slate-600">Loading…</main>;
  }

  const t = overview?.totals;
  return (
    <SuperAdminShell active="send">
      <div className="space-y-4">
        <ModuleBanner tab="send" />
        <FlashNotice flash={flash} />
        <TemplateStateBanner templates={templates} />

        <SectionCard
          title="Overview"
          subtitle={overview ? `${overview.range.label} · India time · ${overview.basis}` : 'Persisted campaign totals'}
        >
          <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
            <DateRangeBar value={dateFilter} onChange={setDateFilter} />
            {access.superAdmin ? (
              <label className="flex items-center gap-1.5 text-xs font-semibold">
                <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />
                Only my campaigns
              </label>
            ) : null}
          </div>
          <div className={`grid gap-3 sm:grid-cols-2 lg:grid-cols-4 ${overviewLoading ? 'opacity-70' : ''}`} aria-busy={overviewLoading}>
            <StatCard label="Total Campaigns" value={t?.campaigns ?? 0} />
            <StatCard label="Total Recipients" value={t?.recipients ?? 0} hint="Eligible numbers queued" />
            <StatCard label="Messages Submitted" value={t?.submitted ?? 0} hint="Accepted by WhatsApp API" />
            <StatCard label="Sent" value={t?.sent ?? 0} />
            <StatCard label="Delivered" value={t?.delivered ?? 0} />
            <StatCard label="Read" value={t?.read ?? 0} />
            <StatCard label="Failed" value={t?.failed ?? 0} />
            <StatCard label="Pending" value={t?.pending ?? 0} hint="Awaiting delivery" />
          </div>
          <div className="mt-5">{overview ? <ActivityChart chart={overview.chart} /> : <p className="sa-muted text-sm">Loading chart…</p>}</div>
        </SectionCard>

        <UploadCard config={config} />

        <CampaignHistory
          dateFilter={dateFilter}
          superAdmin={access.superAdmin}
          mine={mine}
          refreshKey={refreshKey}
          onChanged={() => setRefreshKey((k) => k + 1)}
        />

        {access.superAdmin ? <SuperAdminTools onTemplatesChanged={loadTemplates} /> : null}
      </div>
    </SuperAdminShell>
  );
}
