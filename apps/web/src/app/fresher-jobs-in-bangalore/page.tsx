import type { Metadata } from 'next';
import Link from 'next/link';
import { BengaluruPageFrame } from '@/components/seo/BengaluruPageFrame';
import { LiveJobsGrid } from '@/components/seo/LiveJobsGrid';
import { JsonLd } from '@/components/seo/JsonLd';
import { breadcrumbJsonLd, buildPageMetadata } from '@/lib/seo';
import { fetchPublicJobsServer } from '@/lib/server-jobs';

export const metadata: Metadata = buildPageMetadata({
  title: 'Fresher Jobs in Bangalore – Entry-Level Roles & Career Preparation',
  description:
    'Find fresher jobs in Bangalore for graduates and early-career candidates. Build your free Career Passport, check your ATS resume score, and practice AI mock interviews before applying.',
  path: '/fresher-jobs-in-bangalore',
  keywords: [
    'fresher jobs in Bangalore',
    'entry level jobs in Bengaluru',
    'best IT jobs for freshers in Bengaluru',
    'graduate jobs Bangalore',
    'AI mock interview practice',
  ],
});

const crumbs = breadcrumbJsonLd([
  { name: 'Home', path: '/' },
  { name: 'Jobs in Bangalore', path: '/jobs-in-bangalore' },
  { name: 'Fresher Jobs in Bangalore', path: '/fresher-jobs-in-bangalore' },
]);

const READINESS_STEPS = [
  {
    step: '01',
    title: 'Build Your Career Passport',
    detail:
      'Highlight your degree, academic or personal projects, internships, and core skills in one structured profile that recruiters can scan quickly.',
  },
  {
    step: '02',
    title: 'Check Your ATS Resume Score',
    detail:
      'Review resume structure, clarity, and keyword alignment against entry-level job descriptions before you submit applications.',
  },
  {
    step: '03',
    title: 'Practice with AI Mock Interviews',
    detail:
      'Rehearse self-introductions, technical fundamentals, and HR questions in a low-pressure environment so you feel confident in real rounds.',
  },
  {
    step: '04',
    title: 'Track Every Application',
    detail:
      'Apply to genuine employer-posted openings in Bengaluru and follow shortlisting and interview updates directly from your dashboard.',
  },
];

const FRESHER_TRACKS = [
  'Junior Software Developer & Web Trainee',
  'Software Testing & QA Analyst',
  'Operations & Customer Support Associate',
  'HR & Talent Acquisition Trainee',
  'Junior Finance & Accounting Executive',
  'Digital Marketing & Content Executive',
];

export default async function FresherJobsInBangalorePage() {
  let feed = await fetchPublicJobsServer({
    location: 'Bangalore',
    experience: 'Fresher',
    pageSize: 9,
  });
  if (feed.items.length === 0) {
    feed = await fetchPublicJobsServer({ q: 'Fresher', location: 'Bangalore', pageSize: 9 });
  }
  const activeJobs = feed.items.filter(
    (j) => !j.status || String(j.status).toUpperCase() === 'PUBLISHED',
  );

  return (
    <>
      <JsonLd data={crumbs} />
      <BengaluruPageFrame
        eyebrow="Early Career · Bengaluru"
        title="Fresher Jobs in Bangalore"
        subtitle="Start your career in Bengaluru with verified entry-level openings across technology, operations, HR, finance, and marketing — backed by free Career Passport, ATS resume, and mock interview tools."
        primaryCta={{ href: '/register?role=candidate', label: 'Create Free Candidate Profile' }}
        secondaryCta={{ href: '/jobs?location=Bangalore&experience=Fresher', label: 'Browse Fresher Filters' }}
        breadcrumbs={[
          { name: 'Home', href: '/' },
          { name: 'Jobs in Bangalore', href: '/jobs-in-bangalore' },
          { name: 'Fresher Jobs in Bangalore' },
        ]}
      >
        <LiveJobsGrid
          heading="Current Fresher Openings in Bangalore"
          subheading="Published entry-level roles currently open on CareerBridge."
          jobs={activeJobs}
          browseHref="/jobs?location=Bangalore&experience=Fresher"
          browseLabel="Search all fresher jobs"
          emptyTitle="No Bangalore fresher listings matched right now"
          emptyBody="Employers post new entry-level openings continuously. Create your free Career Passport and polish your resume with our ATS checker so you are ready as soon as matching roles open."
        />

        <section aria-labelledby="readiness-heading" className="space-y-4">
          <h2 id="readiness-heading" className="text-2xl font-bold tracking-tight text-slate-900">
            4-Step First-Job Readiness Plan
          </h2>
          <div className="grid gap-4 sm:grid-cols-2">
            {READINESS_STEPS.map((item) => (
              <div
                key={item.step}
                className="rounded-2xl border border-slate-200 bg-white p-6"
              >
                <span className="text-xs font-extrabold uppercase tracking-widest text-[#1522eb]">
                  Step {item.step}
                </span>
                <h3 className="mt-1.5 text-base font-bold text-slate-900">{item.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600">{item.detail}</p>
              </div>
            ))}
          </div>
        </section>

        <section
          aria-labelledby="tracks-heading"
          className="rounded-2xl border border-slate-200 bg-white p-6 sm:p-8"
        >
          <h2 id="tracks-heading" className="text-xl font-bold text-slate-900">
            Common Entry-Level Career Tracks in Bengaluru
          </h2>
          <p className="mt-1.5 text-sm text-slate-600">
            Freshers in Bengaluru commonly start across both tech parks (Whitefield, Electronic
            City, Manyata Tech Park) and startup corridors (HSR Layout, Koramangala, Indiranagar).
          </p>
          <ul className="mt-4 grid gap-2.5 text-sm text-slate-800 sm:grid-cols-2">
            {FRESHER_TRACKS.map((track) => (
              <li
                key={track}
                className="rounded-xl border border-slate-100 bg-slate-50 px-4 py-2.5 font-medium"
              >
                {track}
              </li>
            ))}
          </ul>
          <div className="mt-6 flex flex-wrap gap-4 border-t border-slate-100 pt-5 text-sm">
            <Link href="/it-jobs-in-bangalore" className="font-semibold text-[#1522eb] hover:underline">
              Explore IT Jobs in Bangalore →
            </Link>
            <Link href="/courses" className="font-semibold text-slate-700 hover:text-[#1522eb] hover:underline">
              Browse Skill Courses →
            </Link>
            <Link href="/welcome" className="font-semibold text-slate-700 hover:text-[#1522eb] hover:underline">
              See All Candidate Tools →
            </Link>
          </div>
        </section>
      </BengaluruPageFrame>
    </>
  );
}
