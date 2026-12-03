import type { Metadata } from 'next';
import Link from 'next/link';
import { BengaluruPageFrame } from '@/components/seo/BengaluruPageFrame';
import { LiveJobsGrid } from '@/components/seo/LiveJobsGrid';
import { JsonLd } from '@/components/seo/JsonLd';
import { breadcrumbJsonLd, buildPageMetadata } from '@/lib/seo';
import { fetchPublicJobsServer } from '@/lib/server-jobs';

export const metadata: Metadata = buildPageMetadata({
  title: 'Jobs in Bangalore (Bengaluru) – Verified Openings Across IT, Fresher & Non-IT Roles',
  description:
    'Explore active jobs in Bangalore across Whitefield, Electronic City, Marathahalli, HSR Layout, Koramangala, Indiranagar, and Manyata Tech Park. Build your free Career Passport and apply directly.',
  path: '/jobs-in-bangalore',
  keywords: [
    'jobs in Bangalore',
    'jobs in Bengaluru',
    'fresher jobs in Bangalore',
    'IT jobs in Bangalore',
    'HR jobs in Bangalore',
    'non IT jobs in Bangalore',
    'work from home jobs in Bangalore',
  ],
});

const crumbs = breadcrumbJsonLd([
  { name: 'Home', path: '/' },
  { name: 'Jobs', path: '/jobs' },
  { name: 'Jobs in Bangalore', path: '/jobs-in-bangalore' },
]);

const HIRING_HUBS = [
  {
    name: 'Whitefield & ITPL',
    focus: 'Enterprise IT campuses, product engineering teams, QA, and cloud operations.',
  },
  {
    name: 'Electronic City',
    focus: 'IT services, embedded systems, operations, finance, and technical support roles.',
  },
  {
    name: 'Marathahalli & Outer Ring Road',
    focus: 'Global capability centres, software development, analytics, and business operations.',
  },
  {
    name: 'HSR Layout & Koramangala',
    focus: 'Startup product teams, full stack developers, digital marketing, sales, and HR roles.',
  },
  {
    name: 'Indiranagar & Central Bengaluru',
    focus: 'Design, marketing, finance, consulting, and mid-size SaaS companies.',
  },
  {
    name: 'Manyata Tech Park & Hebbal',
    focus: 'North Bengaluru technology campuses, enterprise engineering, and corporate hiring.',
  },
];

const ROLE_SHORTCUTS = [
  { label: 'IT & Software Jobs', href: '/it-jobs-in-bangalore' },
  { label: 'Fresher Jobs in Bangalore', href: '/fresher-jobs-in-bangalore' },
  { label: 'HR & Recruitment Roles', href: '/jobs?q=HR&location=Bangalore' },
  { label: 'Finance & Accounting', href: '/jobs?q=Finance&location=Bangalore' },
  { label: 'Digital Marketing', href: '/jobs?q=Digital+Marketing&location=Bangalore' },
  { label: 'Work From Home Roles', href: '/jobs?q=Remote&location=Bangalore' },
];

export default async function JobsInBangalorePage() {
  let feed = await fetchPublicJobsServer({ location: 'Bangalore', pageSize: 9 });
  if (feed.items.length === 0) {
    feed = await fetchPublicJobsServer({ location: 'Bengaluru', pageSize: 9 });
  }
  const activeJobs = feed.items.filter(
    (j) => !j.status || String(j.status).toUpperCase() === 'PUBLISHED',
  );

  return (
    <>
      <JsonLd data={crumbs} />
      <BengaluruPageFrame
        eyebrow="Bengaluru Job Discovery"
        title="Find Jobs in Bangalore (Bengaluru)"
        subtitle="Discover active openings across Bengaluru's technology parks, startups, and corporate hubs. Create your free Career Passport, check your ATS resume match, and track every application in one place."
        primaryCta={{ href: '/jobs?location=Bangalore', label: 'Search Bangalore Jobs' }}
        secondaryCta={{ href: '/register?role=candidate', label: 'Create Free Career Passport' }}
        breadcrumbs={[
          { name: 'Home', href: '/' },
          { name: 'Jobs', href: '/jobs' },
          { name: 'Jobs in Bangalore' },
        ]}
      >
        <LiveJobsGrid
          heading="Active Jobs in Bangalore"
          subheading="Live, employer-published openings currently accepting applications in Bengaluru."
          jobs={activeJobs}
          browseHref="/jobs?location=Bangalore"
          browseLabel="View all Bangalore jobs"
          emptyTitle="New Bangalore openings are added regularly"
          emptyBody="No published listings matched the Bengaluru filter right now. Browse all open roles across India or create your free Career Passport so employers in Bangalore can discover your profile."
        />

        <section aria-labelledby="hubs-heading" className="space-y-4">
          <div>
            <h2 id="hubs-heading" className="text-2xl font-bold tracking-tight text-slate-900">
              Major Hiring Hubs Across Bengaluru
            </h2>
            <p className="mt-1 text-sm text-slate-600">
              Employers across Bengaluru hire in distinct corridors. Use city and distance filters on
              CareerBridge to find roles near your preferred commute area.
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {HIRING_HUBS.map((hub) => (
              <div
                key={hub.name}
                className="rounded-2xl border border-slate-200 bg-white p-5"
              >
                <h3 className="text-base font-bold text-slate-900">{hub.name}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-600">{hub.focus}</p>
              </div>
            ))}
          </div>
        </section>

        <section
          aria-labelledby="categories-heading"
          className="rounded-2xl border border-slate-200 bg-white p-6 sm:p-8"
        >
          <h2 id="categories-heading" className="text-xl font-bold text-slate-900">
            Explore Roles by Track in Bengaluru
          </h2>
          <p className="mt-1.5 text-sm text-slate-600">
            Jump directly into focused job searches or prepare with CareerBridge&apos;s free AI
            resume and mock interview tools.
          </p>
          <div className="mt-5 flex flex-wrap gap-2.5">
            {ROLE_SHORTCUTS.map((item) => (
              <Link
                key={item.label}
                href={item.href}
                className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-2 text-sm font-semibold text-slate-800 no-underline transition-colors hover:border-[#1522eb] hover:text-[#1522eb]"
              >
                {item.label}
              </Link>
            ))}
          </div>
          <div className="mt-6 flex flex-wrap gap-4 border-t border-slate-100 pt-5 text-sm">
            <Link href="/welcome" className="font-semibold text-[#1522eb] hover:underline">
              Explore Candidate AI Tools →
            </Link>
            <Link
              href="/recruitment-solutions-bangalore"
              className="font-semibold text-slate-700 hover:text-[#1522eb] hover:underline"
            >
              Hiring in Bangalore? See Employer Solutions →
            </Link>
          </div>
        </section>
      </BengaluruPageFrame>
    </>
  );
}
