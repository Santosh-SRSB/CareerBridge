'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { downloadCampaignSample, uploadCampaignFile } from '@/lib/api';
import {
  clientFileError,
  formatBytes,
  newIdempotencyKey,
  type CampaignConfig,
} from '@/lib/whatsapp-campaigns';
import { ActionBtn } from '../admin-tab-ui';
import { FlashNotice, SectionCard, errorText, useReportDownload, type Flash } from './send-ui';

/** Step 1: upload. The file is validated on the server; the admin continues on the campaign's own page. */
export function UploadCard({ config }: { config: CampaignConfig | null }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const keyRef = useRef<{ signature: string; key: string } | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [country, setCountry] = useState('');
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState<Flash>(null);
  const sample = useReportDownload();
  const disabled = config ? !config.enabled : false;

  function choose(next: File | null) {
    setFlash(null);
    if (!next) {
      setFile(null);
      return;
    }
    const problem = clientFileError(next, config?.limits.maxFileBytes ?? 0);
    if (problem) {
      setFile(null);
      setFlash({ tone: 'error', text: problem });
      if (input.current) input.current.value = '';
      return;
    }
    setFile(next);
  }

  async function upload() {
    if (!file || busy) return;
    setBusy(true);
    setFlash(null);
    // The same file + country keeps the same key, so a retried click can never create a second draft.
    const signature = `${file.name}:${file.size}:${file.lastModified}:${country.trim().toUpperCase()}`;
    if (keyRef.current?.signature !== signature) keyRef.current = { signature, key: newIdempotencyKey() };
    try {
      const result = await uploadCampaignFile(file, {
        defaultCountry: country.trim() ? country.trim().toUpperCase() : undefined,
        idempotencyKey: keyRef.current.key,
      });
      router.push(`/adminsrsb/send/${result.campaign.id}`);
    } catch (err) {
      setFlash({ tone: 'error', text: errorText(err, 'The file could not be uploaded.') });
      setBusy(false);
    }
  }

  return (
    <SectionCard
      title="New campaign"
      subtitle="Upload an Excel or CSV file of recipients. Nothing is sent until you review and confirm."
      actions={
        <ActionBtn tone="secondary" disabled={Boolean(sample.busy.sample)} onClick={() => void sample.run('sample', downloadCampaignSample)}>
          {sample.busy.sample ? 'Preparing…' : 'Download sample file'}
        </ActionBtn>
      }
    >
      <div className="space-y-3">
        {disabled ? (
          <FlashNotice flash={{ tone: 'error', text: 'WhatsApp campaigns are switched off by a Super Admin.' }} />
        ) : null}
        <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
          <label className="block text-sm">
            <span className="sa-label block">Recipients file (.xlsx, .xls, .csv)</span>
            <input
              ref={input}
              type="file"
              accept=".xlsx,.xls,.csv"
              disabled={busy || disabled}
              onChange={(e) => choose(e.target.files?.[0] ?? null)}
              className="sa-input mt-1 w-full px-3 py-2 text-sm"
              data-testid="campaign-file-input"
            />
          </label>
          <label className="block text-sm sm:w-48">
            <span className="sa-label block">Default country (ISO)</span>
            <input
              value={country}
              maxLength={2}
              placeholder={config?.defaultCountry ?? 'IN'}
              onChange={(e) => setCountry(e.target.value.replace(/[^a-zA-Z]/g, ''))}
              disabled={busy || disabled}
              className="sa-input mt-1 w-full px-3 py-2 text-sm uppercase"
              aria-describedby="country-help"
            />
          </label>
        </div>
        <p id="country-help" className="sa-muted text-xs">
          Used only for numbers written without a country code. Numbers that start with + or a country code keep their own country.
          {config ? ` Limit: ${formatBytes(config.limits.maxFileBytes)} and ${config.limits.maxRows.toLocaleString('en-IN')} rows.` : ''}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="sa-btn" disabled={!file || busy || disabled} onClick={() => void upload()}>
            {busy ? 'Uploading and validating…' : 'Upload and validate'}
          </button>
          {file ? (
            <span className="sa-muted text-xs">
              {file.name} · {formatBytes(file.size)}
            </span>
          ) : null}
        </div>
        <FlashNotice flash={flash} />
        <FlashNotice flash={sample.flash} />
      </div>
    </SectionCard>
  );
}
