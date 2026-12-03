import type { JobCard, JobDetail, PagedJobs } from '@careerbridge/shared';

function resolveServerApiUrl(): string {
  return (process.env.NEXT_PUBLIC_API_URL || '').trim().replace(/\/$/, '');
}

/**
 * Unwraps CareerBridge's `{ success: true, data: T }` response envelope.
 * Also supports raw payloads if a test or proxy returns `T` directly.
 */
export function unwrapApiData<T>(payload: unknown): T | null {
  if (!payload || typeof payload !== 'object') return null;
  if ('data' in payload && (payload as { data?: unknown }).data !== undefined) {
    return (payload as { data: T }).data;
  }
  return payload as T;
}

export async function fetchPublicJobsServer(params?: {
  q?: string;
  location?: string;
  category?: string;
  experience?: string;
  page?: number;
  pageSize?: number;
  revalidateSeconds?: number;
}): Promise<PagedJobs> {
  const api = resolveServerApiUrl();
  const empty: PagedJobs = { items: [], page: params?.page || 1, pageSize: params?.pageSize || 20, total: 0 };
  if (!api) return empty;

  const sp = new URLSearchParams();
  if (params?.q) sp.set('q', params.q);
  if (params?.location) sp.set('location', params.location);
  if (params?.category) sp.set('category', params.category);
  if (params?.experience) sp.set('experience', params.experience);
  sp.set('page', String(params?.page || 1));
  sp.set('pageSize', String(params?.pageSize || 20));
  sp.set('sort', 'newest');

  try {
    const res = await fetch(`${api}/jobs?${sp.toString()}`, {
      next: { revalidate: params?.revalidateSeconds ?? 300 },
    });
    if (!res.ok) return empty;
    const raw = await res.json();
    const data = unwrapApiData<PagedJobs>(raw);
    if (!data || !Array.isArray(data.items)) return empty;
    return data;
  } catch {
    return empty;
  }
}

export async function fetchPublicJobDetailServer(
  id: string,
  revalidateSeconds = 300,
): Promise<JobDetail | null> {
  const api = resolveServerApiUrl();
  if (!api || !id?.trim()) return null;

  try {
    const res = await fetch(`${api}/jobs/${encodeURIComponent(id.trim())}`, {
      next: { revalidate: revalidateSeconds },
    });
    if (!res.ok) return null;
    const raw = await res.json();
    const data = unwrapApiData<JobDetail>(raw);
    if (!data || !data.id) return null;
    return data;
  } catch {
    return null;
  }
}

export type SitemapJobItem = Pick<JobCard, 'id' | 'publishedAt' | 'status'> & {
  updatedAt?: string | null;
  createdAt?: string | null;
};

/** Fetches all currently published jobs for sitemap.xml (capped safely at 2,000 URLs). */
export async function fetchPublishedJobsForSitemap(): Promise<SitemapJobItem[]> {
  const api = resolveServerApiUrl();
  if (!api) return [];

  const out: SitemapJobItem[] = [];
  const pageSize = 100;
  let page = 1;
  let total = Infinity;

  try {
    while (out.length < total && page <= 20) {
      const res = await fetch(`${api}/jobs?page=${page}&pageSize=${pageSize}&sort=newest`, {
        next: { revalidate: 3600 },
      });
      if (!res.ok) break;
      const raw = await res.json();
      const data = unwrapApiData<{ items?: SitemapJobItem[]; total?: number }>(raw);
      const items = data?.items ?? [];
      if (typeof data?.total === 'number') total = data.total;
      for (const job of items) {
        if (!job?.id) continue;
        if (job.status && String(job.status).toUpperCase() !== 'PUBLISHED') continue;
        out.push(job);
      }
      if (items.length < pageSize) break;
      page += 1;
    }
  } catch {
    return out;
  }

  return out;
}
