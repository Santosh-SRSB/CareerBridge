'use client';

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { canOpenAdminTab } from '@/lib/admin-portal';
import { getStoredUser, isPlatformRole, isSuperAdminRole } from '@/lib/session';
import { createSingleFlight } from '@/lib/admin-report-export';
import {
  DATE_PRESETS,
  campaignDownloadFailureText,
  dateFilterError,
  formatCount,
  type DateFilter,
  type PillTone,
} from '@/lib/whatsapp-campaigns';

const noopSubscribe = () => () => undefined;

/** Same gate as the other admin tabs: signed-in staff whose role may open "Send". */
export function useSendAccess() {
  const router = useRouter();
  // `undefined` on the server and during hydration, then the stored role (or null when signed out).
  const role = useSyncExternalStore<string | null | undefined>(
    noopSubscribe,
    () => getStoredUser()?.role ?? null,
    () => undefined,
  );
  useEffect(() => {
    if (role === undefined) return;
    if (!isPlatformRole(role)) router.replace('/adminsrsb');
    else if (!canOpenAdminTab(role, 'send')) router.replace('/adminsrsb/dashboard');
  }, [role, router]);
  const allowed = role !== undefined && isPlatformRole(role) && canOpenAdminTab(role, 'send');
  return { ready: allowed, superAdmin: isSuperAdminRole(role), role: role ?? null };
}

export function errorText(err: unknown, fallback = 'Something went wrong. Please try again.'): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

const TONE_CLASS: Record<PillTone, string> = {
  ok: 'sa-pill--ok',
  warn: 'sa-pill--warn',
  bad: 'sa-pill--bad',
  neutral: '',
};

export function Pill({ tone, children }: { tone: PillTone; children: ReactNode }) {
  return <span className={`sa-pill ${TONE_CLASS[tone]}`}>{children}</span>;
}

export type Flash = { tone: 'ok' | 'error'; text: string } | null;

export function FlashNotice({ flash }: { flash: Flash }) {
  if (!flash) return null;
  return (
    <div
      role={flash.tone === 'error' ? 'alert' : 'status'}
      className={`sa-notice px-4 py-3 text-sm font-semibold ${flash.tone === 'error' ? 'sa-notice--error' : ''}`}
    >
      {flash.text}
    </div>
  );
}

export function StatCard({ label, value, hint }: { label: string; value: number | string; hint?: string }) {
  return (
    <div className="sa-kpi min-w-0 p-4 shadow-[var(--sa-shadow)]" data-testid={`stat-${label.toLowerCase().replace(/\s+/g, '-')}`}>
      <p className="sa-label">{label}</p>
      <p className="sa-value mt-1.5 text-2xl [overflow-wrap:anywhere]">{typeof value === 'number' ? formatCount(value) : value}</p>
      {hint ? <p className="sa-muted mt-1 text-[11px]">{hint}</p> : null}
    </div>
  );
}

export function SectionCard({
  title,
  subtitle,
  actions,
  children,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="sa-card overflow-hidden border-t-[3px] border-t-[var(--sa-brand)]">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="min-w-0">
          <h2 className="sa-brand-text text-sm font-bold uppercase tracking-wide">{title}</h2>
          {subtitle ? <p className="sa-muted text-xs">{subtitle}</p> : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      <div className="border-t border-[var(--sa-tint2)] p-4">{children}</div>
    </section>
  );
}

export function DateRangeBar({
  value,
  onChange,
}: {
  value: DateFilter;
  onChange: (next: DateFilter) => void;
}) {
  const error = dateFilterError(value);
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="date-range-bar">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Date range">
        {DATE_PRESETS.map((preset) => {
          const active = value.preset === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              aria-pressed={active}
              onClick={() => onChange({ ...value, preset: preset.id })}
              className={`sa-chip min-h-9 px-3 text-[11px] ${active ? 'sa-btn' : ''}`}
            >
              {preset.label}
            </button>
          );
        })}
      </div>
      {value.preset === 'custom' ? (
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs">
            <span className="sa-label block">From</span>
            <input
              type="date"
              value={value.from}
              onChange={(e) => onChange({ ...value, from: e.target.value })}
              className="sa-input px-2 py-1.5 text-sm"
            />
          </label>
          <label className="text-xs">
            <span className="sa-label block">To</span>
            <input
              type="date"
              value={value.to}
              onChange={(e) => onChange({ ...value, to: e.target.value })}
              className="sa-input px-2 py-1.5 text-sm"
            />
          </label>
        </div>
      ) : null}
      {error && value.preset === 'custom' && (value.from || value.to) ? (
        <p role="alert" className="sa-error-text text-xs font-semibold">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function Pagination({
  page,
  pageSize,
  total,
  onPage,
  disabled,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
  disabled?: boolean;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-1 pt-3 text-xs">
      <span className="sa-muted">
        {formatCount(from)}–{formatCount(to)} of {formatCount(total)}
      </span>
      <div className="flex items-center gap-2">
        <button type="button" className="sa-act sa-act--line" disabled={disabled || page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </button>
        <span className="sa-muted">
          Page {page} of {pages}
        </span>
        <button type="button" className="sa-act sa-act--line" disabled={disabled || page >= pages} onClick={() => onPage(page + 1)}>
          Next
        </button>
      </div>
    </div>
  );
}

export function ProgressBar({ value, label }: { value: number; label: string }) {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped}
      className="h-3 w-full overflow-hidden rounded-full bg-[var(--sa-tint)]"
    >
      <div className="h-full rounded-full bg-[var(--sa-brand)] transition-[width] duration-500" style={{ width: `${clamped}%` }} />
    </div>
  );
}

/** Single-flight Excel download with a status line; one report per key at a time. */
export function useReportDownload() {
  const [flight] = useState(() => createSingleFlight<string>());
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [flash, setFlash] = useState<Flash>(null);

  async function run(key: string, task: () => Promise<string>) {
    if (flight.isRunning(key)) return;
    setFlash(null);
    setBusy((b) => ({ ...b, [key]: true }));
    try {
      const fileName = await flight.run(key, task);
      setFlash({ tone: 'ok', text: `Downloaded ${fileName}` });
    } catch (err) {
      setFlash({ tone: 'error', text: campaignDownloadFailureText(err) });
    } finally {
      setBusy((b) => ({ ...b, [key]: false }));
    }
  }
  return { busy, flash, run, clear: () => setFlash(null) };
}

/** Runs `tick` every `ms` while the tab is visible; `null` disables polling. Cleans up on unmount. */
export function usePolling(tick: () => void, ms: number | null) {
  const saved = useRef(tick);
  useEffect(() => {
    saved.current = tick;
  });
  useEffect(() => {
    if (!ms) return undefined;
    const id = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      saved.current();
    }, ms);
    return () => window.clearInterval(id);
  }, [ms]);
}
