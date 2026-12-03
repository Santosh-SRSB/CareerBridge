import Link from 'next/link';
import type { JobCard } from '@careerbridge/shared';
import { formatJobType, formatSalary } from '@/lib/match';

type LiveJobsGridProps = {
  heading: string;
  subheading: string;
  jobs: JobCard[];
  browseHref: string;
  browseLabel: string;
  emptyTitle: string;
  emptyBody: string;
};

/**
 * Renders only genuine, live published jobs from the API.
 * When no matching jobs are open, shows a helpful empty state — never invented listings.
 */
export function LiveJobsGrid({
  heading,
  subheading,
  jobs,
  browseHref,
  browseLabel,
  emptyTitle,
  emptyBody,
}: LiveJobsGridProps) {
  return (
    <section aria-labelledby="live-jobs-heading" className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="live-jobs-heading" className="text-2xl font-bold tracking-tight text-slate-900">
            {heading}
          </h2>
          <p className="mt-1 text-sm text-slate-600">{subheading}</p>
        </div>
        <Link
          href={browseHref}
          className="text-sm font-semibold text-[#1522eb] no-underline hover:underline"
        >
          {browseLabel} →
        </Link>
      </div>

      {jobs.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-7 text-center sm:p-9">
          <h3 className="text-lg font-bold text-slate-900">{emptyTitle}</h3>
          <p className="mx-auto mt-2 max-w-xl text-sm leading-relaxed text-slate-600">
            {emptyBody}
          </p>
          <div className="mt-5 flex flex-wrap justify-center gap-3">
            <Link
              href="/jobs"
              className="inline-flex min-h-10 items-center justify-center rounded-xl bg-[#1522eb] px-5 py-2 text-sm font-semibold text-white no-underline hover:bg-[#1019b8]"
            >
              Browse All Open Jobs
            </Link>
            <Link
              href="/register?role=candidate"
              className="inline-flex min-h-10 items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-2 text-sm font-semibold text-slate-800 no-underline hover:bg-slate-50"
            >
              Create Free Career Passport
            </Link>
          </div>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {jobs.map((job) => {
            const salary = formatSalary(job.salaryMin, job.salaryMax);
            return (
              <article
                key={job.id}
                className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-xs transition-shadow hover:shadow-md"
              >
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-[#1522eb]">
                    {[formatJobType(job.jobType), job.city].filter(Boolean).join(' · ')}
                  </p>
                  <h3 className="mt-1.5 text-base font-bold text-slate-900">
                    <Link
                      href={`/jobs/${job.id}`}
                      className="text-slate-900 no-underline hover:text-[#1522eb]"
                    >
                      {job.title}
                    </Link>
                  </h3>
                  <p className="mt-0.5 text-sm font-medium text-slate-600">{job.companyName}</p>
                  {salary && salary !== 'Not disclosed' ? (
                    <p className="mt-2 text-xs font-semibold text-slate-800">{salary} / year</p>
                  ) : null}
                  {job.requiredSkills?.length ? (
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {job.requiredSkills.slice(0, 4).map((skill) => (
                        <span
                          key={skill}
                          className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700"
                        >
                          {skill}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="mt-4 pt-3 border-t border-slate-100">
                  <Link
                    href={`/jobs/${job.id}`}
                    className="text-sm font-semibold text-[#1522eb] no-underline hover:underline"
                  >
                    View job details →
                  </Link>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
