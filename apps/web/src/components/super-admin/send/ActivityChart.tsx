'use client';

import { formatCount, labelIndices, niceMax, shortDay, type CampaignOverview } from '@/lib/whatsapp-campaigns';

const SERIES = [
  { key: 'submitted', label: 'Submitted', color: '#d97706' },
  { key: 'delivered', label: 'Delivered', color: '#059669' },
  { key: 'read', label: 'Read', color: '#2563eb' },
  { key: 'failed', label: 'Failed', color: '#dc2626' },
] as const;

const W = 720;
const H = 240;
const PAD = { left: 44, right: 12, top: 12, bottom: 28 };

/** Date-wise activity, drawn from persisted per-day totals (campaigns counted on their creation day, IST). */
export function ActivityChart({ chart }: { chart: CampaignOverview['chart'] }) {
  const max = niceMax(Math.max(0, ...chart.flatMap((d) => SERIES.map((s) => d[s.key]))));
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (chart.length <= 1 ? innerW / 2 : (i / (chart.length - 1)) * innerW);
  const y = (v: number) => PAD.top + innerH - (v / max) * innerH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => Math.round(max * t));
  const hasData = chart.some((d) => SERIES.some((s) => d[s.key] > 0));

  return (
    <div data-testid="activity-chart">
      <div className="mb-2 flex flex-wrap gap-3 text-xs">
        {SERIES.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: s.color }} aria-hidden="true" />
            {s.label}
          </span>
        ))}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Messages per day" className="h-auto w-full">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} stroke="currentColor" strokeOpacity={0.12} />
            <text x={PAD.left - 6} y={y(t) + 3} textAnchor="end" fontSize={10} fill="currentColor" opacity={0.6}>
              {formatCount(t)}
            </text>
          </g>
        ))}
        {labelIndices(chart.length).map((i) => (
          <text key={i} x={x(i)} y={H - 8} textAnchor="middle" fontSize={10} fill="currentColor" opacity={0.6}>
            {shortDay(chart[i]!.day)}
          </text>
        ))}
        {SERIES.map((s) => (
          <g key={s.key}>
            <polyline
              fill="none"
              stroke={s.color}
              strokeWidth={2}
              strokeLinejoin="round"
              points={chart.map((d, i) => `${x(i)},${y(d[s.key])}`).join(' ')}
            />
            {chart.length <= 45
              ? chart.map((d, i) => (
                  <circle key={d.day} cx={x(i)} cy={y(d[s.key])} r={2.5} fill={s.color}>
                    <title>{`${d.day} · ${s.label}: ${d[s.key]}`}</title>
                  </circle>
                ))
              : null}
          </g>
        ))}
      </svg>
      {!hasData ? <p className="sa-muted mt-1 text-xs">No campaign activity in this period.</p> : null}
      <details className="mt-2 text-xs">
        <summary className="cursor-pointer font-semibold">Show as table</summary>
        <div className="mt-2 max-h-64 overflow-auto">
          <table className="sa-table min-w-full text-left">
            <thead>
              <tr>
                <th className="px-2 py-1">Day</th>
                <th className="px-2 py-1">Campaigns</th>
                <th className="px-2 py-1">Recipients</th>
                {SERIES.map((s) => (
                  <th key={s.key} className="px-2 py-1">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {chart.map((d) => (
                <tr key={d.day}>
                  <td className="px-2 py-1">{d.day}</td>
                  <td className="px-2 py-1">{formatCount(d.campaigns)}</td>
                  <td className="px-2 py-1">{formatCount(d.recipients)}</td>
                  {SERIES.map((s) => (
                    <td key={s.key} className="px-2 py-1">
                      {formatCount(d[s.key])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
