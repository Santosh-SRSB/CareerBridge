'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { getCampaign } from '@/lib/api';
import { pollIntervalMs, type CampaignDetail } from '@/lib/whatsapp-campaigns';
import { ModuleBanner } from '../admin-tab-ui';
import { SuperAdminShell } from '../SuperAdminShell';
import { CampaignProgress } from './CampaignProgress';
import { DraftWizard } from './DraftWizard';
import { FlashNotice, errorText, usePolling, useSendAccess } from './send-ui';

/** One campaign: the guided wizard while it is a draft, live progress + recipient report afterwards. State is all server-side, so a refresh resumes exactly here. */
export function CampaignDetailView({ campaignId }: { campaignId: string }) {
  const access = useSendAccess();
  const [detail, setDetail] = useState<CampaignDetail | null>(null);
  const [error, setError] = useState('');
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [tick, setTick] = useState(0);
  const hasDetail = useRef(false);

  useEffect(() => {
    if (!access.ready) return undefined;
    let cancelled = false;
    getCampaign(campaignId)
      .then((result) => {
        if (cancelled) return;
        hasDetail.current = true;
        setDetail(result);
        setError('');
        setLastUpdated(new Date());
      })
      .catch((err) => {
        // A failed background refresh keeps showing the last good data.
        if (!cancelled && !hasDetail.current) setError(errorText(err, 'This campaign could not be loaded.'));
      });
    return () => {
      cancelled = true;
    };
  }, [access.ready, campaignId, tick]);

  usePolling(() => setTick((t) => t + 1), detail ? pollIntervalMs(detail.campaign.status) : null);

  if (!access.ready) {
    return <main className="flex min-h-screen items-center justify-center bg-[#f4f7f6] text-sm text-slate-600">Loading…</main>;
  }

  return (
    <SuperAdminShell active="send">
      <div className="space-y-4">
        <ModuleBanner tab="send" />
        <Link href="/adminsrsb/send" className="sa-act sa-act--line inline-flex">
          ← All campaigns
        </Link>
        {error ? <FlashNotice flash={{ tone: 'error', text: error }} /> : null}
        {!detail && !error ? <p className="sa-muted text-sm">Loading campaign…</p> : null}
        {detail?.campaign.status === 'DRAFT' ? (
          <DraftWizard detail={detail} onUpdated={setDetail} />
        ) : detail ? (
          <CampaignProgress detail={detail} lastUpdated={lastUpdated} onRefresh={() => setTick((t) => t + 1)} />
        ) : null}
      </div>
    </SuperAdminShell>
  );
}
