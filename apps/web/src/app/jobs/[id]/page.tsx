import type { Metadata } from 'next';
import { JsonLd } from '@/components/seo/JsonLd';
import { breadcrumbJsonLd, buildPageMetadata, jobPostingJsonLd } from '@/lib/seo';
import { fetchPublicJobDetailServer } from '@/lib/server-jobs';
import { JobDetailClient } from './JobDetailClient';

type PageProps = {
  params: Promise<{ id: string }>;
};

function isPublishedJob(status: string | null | undefined): boolean {
  return String(status || '').toUpperCase() === 'PUBLISHED';
}

function summarizeDescription(raw: string | null | undefined, fallback: string): string {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return clean.length > 155 ? `${clean.slice(0, 152).trimEnd()}...` : clean;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { id } = await params;
  const job = await fetchPublicJobDetailServer(id);

  if (!job || !isPublishedJob(job.status)) {
    return buildPageMetadata({
      title: 'Job No Longer Available',
      description: 'This job posting is closed or no longer accepting applications. Browse active jobs on SRSB CareerBridge.',
      path: `/jobs/${id}`,
      index: false,
      follow: true,
    });
  }

  const locationPart = job.city ? ` in ${job.city}` : '';
  const companyPart = job.companyName ? ` at ${job.companyName}` : '';
  const title = `${job.title}${locationPart}${companyPart}`;
  const fallbackDesc = `Apply for ${job.title}${locationPart}${companyPart} on SRSB CareerBridge.`;

  return buildPageMetadata({
    title,
    description: summarizeDescription(job.description, fallbackDesc),
    path: `/jobs/${job.id}`,
  });
}

export default async function JobDetailPage({ params }: PageProps) {
  const { id } = await params;
  const job = await fetchPublicJobDetailServer(id);
  const published = Boolean(job && isPublishedJob(job.status));
  const safeJob = published ? job : null;
  const apiConfigured = Boolean((process.env.NEXT_PUBLIC_API_URL || '').trim());
  // Only show unavailable on SSR when the API was configured and returned null or a non-published job.
  const unavailable = apiConfigured && !published;

  const jobSchema = safeJob ? jobPostingJsonLd(safeJob) : null;
  const crumbs = safeJob
    ? breadcrumbJsonLd([
        { name: 'Home', path: '/' },
        { name: 'Jobs', path: '/jobs' },
        { name: safeJob.title, path: `/jobs/${safeJob.id}` },
      ])
    : null;

  return (
    <>
      {jobSchema ? <JsonLd data={jobSchema} /> : null}
      {crumbs ? <JsonLd data={crumbs} /> : null}
      <JobDetailClient jobId={id} initialJob={safeJob} unavailable={unavailable} />
    </>
  );
}
