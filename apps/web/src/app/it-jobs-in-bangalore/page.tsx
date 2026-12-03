import type { Metadata } from 'next';
import Link from 'next/link';
import { BengaluruPageFrame } from '@/components/seo/BengaluruPageFrame';
import { LiveJobsGrid } from '@/components/seo/LiveJobsGrid';
import { JsonLd } from '@/components/seo/JsonLd';
import { breadcrumbJsonLd, buildPageMetadata } from '@/lib/seo';
import { fetchPublicJobsServer } from '@/lib/server-jobs';

export const metadata: Metadata = buildPageMetadata({
  title: 'IT & Software Developer Jobs in Bangalore (Bengaluru)',
  description:
    'Find IT jobs and software developer roles in Bengaluru across Full Stack, React, Java, Python, QA testing, and cloud engineering. Apply directly on SRSB CareerBridge.',
  path: '/it-jobs-in-bangalore',
  keywords: [
    'IT jobs in Bangalore',
    'IT jobs in Bengaluru',
    'software developer jobs in Bangalore',
    'full stack developer jobs in Bangalore',
    'React developer jobs in Bangalore',
    'Java developer jobs in Bangalore',
    'Python developer jobs in Bangalore',
    'software testing jobs in Bangalore',
  ],
});

const crumbs = breadcrumbJsonLd([
  { name: 'Home', path: '/' },
  { name: 'Jobs in Bangalore', path: '/jobs-in-bangalore' },
  { name: 'IT Jobs in Bangalore', path: '/it-jobs-in-bangalore' },
]);

const TECH_STACKS = [
  {
    name: 'Full Stack & Frontend',
    skills: 'React, Next.js, TypeScript, Node.js, HTML/CSS, REST APIs',
    query: 'Full Stack',
  },
  {
    name: 'Backend & Enterprise Java',
    skills: 'Java, Spring Boot, Microservices, PostgreSQL, SQL',
    query: 'Java',
  },
  {
    name: 'Python, Data & AI',
    skills: 'Python, FastAPI/Django, SQL, Data Analytics, Machine Learning',
    query: 'Python',
  },
  {
    name: 'Software Testing & QA',
    skills: 'Manual Testing, Automation, Selenium, Playwright, API Testing',
    query: 'Testing',
  },
];

export default async function ItJobsInBangalorePage() {
  let feed = await fetchPublicJobsServer({
    location: 'Bangalore',
    category: 'IT & Software',
    pageSize: 9,
  });
  if (feed.items.length === 0) {
    feed = await fetchPublicJobsServer({ q: 'Developer', location: 'Bangalore', pageSize: 9 });
  }
  const activeJobs = feed.items.filter(
    (j) => !j.status || String(j.status).toUpperCase() === 'PUBLISHED',
  );

  return (
    <>
      <JsonLd data={crumbs} />
      <BengaluruPageFrame
        eyebrow="Technology & Engineering · Bengaluru"
        title="IT & Software Developer Jobs in Bangalore"
        subtitle="Discover software engineering, full stack, React, Java, Python, and QA openings across Bengaluru's tech corridors including Whitefield, Electronic City, Marathahalli, Manyata Tech Park, and HSR Layout."
        primaryCta={{ href: '/jobs?q=Developer&location=Bangalore', label: 'Search Tech Jobs' }}
        secondaryCta={{ href: '/welcome', label: 'Check ATS Resume Score' }}
        breadcrumbs={[
          { name: 'Home', href: '/' },
          { name: 'Jobs in Bangalore', href: '/jobs-in-bangalore' },
          { name: 'IT Jobs in Bangalore' },
        ]}
      >
        <LiveJobsGrid
          heading="Open IT & Software Roles in Bengaluru"
          subheading="Verified employer-published engineering and technology positions."
          jobs={activeJobs}
          browseHref="/jobs?q=Developer&location=Bangalore"
          browseLabel="Browse all IT jobs"
          emptyTitle="No Bangalore IT openings matched right now"
          emptyBody="New software and IT roles are posted regularly. Check all open jobs across India or complete your Career Passport with your technical stack so recruiters can match you automatically."
        />

        <section aria-labelledby="stacks-heading" className="space-y-4">
          <h2 id="stacks-heading" className="text-2xl font-bold tracking-tight text-slate-900">
            Search by Technology Track in Bangalore
          </h2>
          <div className="grid gap-4 sm:grid-cols-2">
            {TECH_STACKS.map((stack) => (
              <div
                key={stack.name}
                className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-6"
              >
                <div>
                  <h3 className="text-base font-bold text-slate-900">{stack.name}</h3>
                  <p className="mt-1.5 text-sm text-slate-600">{stack.skills}</p>
                </div>
                <div className="mt-4">
                  <Link
                    href={`/jobs?q=${encodeURIComponent(stack.query)}&location=Bangalore`}
                    className="text-sm font-semibold text-[#1522eb] no-underline hover:underline"
                  >
                    Search {stack.name} roles →
                  </Link>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-2xl border border-slate-200 bg-white p-6 sm:p-8">
          <h2 className="text-xl font-bold text-slate-900">
            Standing Out in Bengaluru Tech Screening
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            Technical hiring teams in Bengaluru look for clear project ownership, clean skill
            alignment, and problem-solving readiness. Use CareerBridge&apos;s ATS Resume Score to
            spot missing technical keywords honestly and practice technical rounds with AI Mock
            Interviews before your live interview.
          </p>
          <div className="mt-5 flex flex-wrap gap-4 text-sm">
            <Link href="/fresher-jobs-in-bangalore" className="font-semibold text-[#1522eb] hover:underline">
              Fresher IT Jobs in Bangalore →
            </Link>
            <Link href="/jobs-in-bangalore" className="font-semibold text-slate-700 hover:text-[#1522eb] hover:underline">
              All Jobs in Bangalore →
            </Link>
          </div>
        </section>
      </BengaluruPageFrame>
    </>
  );
}
