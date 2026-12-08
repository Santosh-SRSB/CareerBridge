'use client';

import { use } from 'react';
import { CampaignDetailView } from '@/components/super-admin/send/CampaignDetailView';

export default function AdminSendCampaignPage({ params }: { params: Promise<{ campaignId: string }> }) {
  const { campaignId } = use(params);
  return <CampaignDetailView campaignId={campaignId} />;
}
