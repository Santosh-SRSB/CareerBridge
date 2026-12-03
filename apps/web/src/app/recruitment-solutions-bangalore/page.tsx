import type { Metadata } from 'next';
import Link from 'next/link';
import { BengaluruPageFrame } from '@/components/seo/BengaluruPageFrame';
import { JsonLd } from '@/components/seo/JsonLd';
import { breadcrumbJsonLd, buildPageMetadata } from '@/lib/seo';

export const metadata: Metadata = buildPageMetadata({
  title: 'Recruitment Solutions & Hiring Platform in Bangalore, India',
  description:
    'Post jobs, discover structured candidate profiles, and manage hiring pipelines faster with AI-powered candidate matching on SRSB CareerBridge for companies in Bengaluru and across India.',
  path: '/recruitment-solutions-bangalore',
  keywords: [
    'recruitment software in Bangalore',
    'hiring platform in Bangalore',
    'AI recruitment software',
    'applicant tracking system India',
    'candidate database platform',
    'talent acquisition platform Bangalore',
  ],
});

const crumbs = breadcrumbJsonLd([
  { name: 'Home', path: '/' },
  { name: 'For Employers', path: '/employer/welcome' },
  { name: 'Recruitment Solutions in Bangalore', path: '/recruitment-solutions-bangalore' },
]);

const CAPABILITIES = [
  {
    title: 'Post Jobs & Reach Relevant Candidates',
    body: 'Publish structured job postings with skills, experience range, city, and work mode so candidates across Bengaluru and India can find and apply cleanly.',
  },
  {
    title: 'AI-Powered Candidate Matching',
    body: 'Review skill, experience, and location match breakdowns for every applicant instead of sorting unstructured resumes manually.',
  },
  {
    title: 'Structured Candidate Profiles (Career Passports)',
    body: 'Evaluate consistent candidate profiles with verified skills, education, projects, and resumes in a single recruiter workspace.',
  },
  {
    title: 'Hiring Pipeline & Interview Scheduling',
    body: 'Shortlist candidates, schedule interviews, and track application stages in one unified employer dashboard.',
  },
];

const WORKFLOW_FIT = [
  {
    segment: 'Startups & Growing Teams',
    detail:
      'Self-serve job posting, transparent concurrent-slot plans, and fast shortlisting for product, engineering, sales, and operations roles across HSR Layout, Koramangala, Indiranagar, and beyond.',
  },
  {
    segment: 'Mid-Size & Enterprise Hiring Teams',
    detail:
      'Multi-seat recruiter access, candidate database views, and custom Enterprise plans for ongoing hiring across Whitefield, Electronic City, Marathahalli, Manyata Tech Park, and pan-India locations.',
  },
  {
    segment: 'Managed Staffing Support',
    detail:
      'Need end-to-end hiring assistance alongside self-serve software? Connect with the SRSB Workforce Solutions team directly through our employer plans page.',
  },
];

export default function RecruitmentSolutionsBangalorePage() {
  return (
    <>
      <JsonLd data={crumbs} />
      <BengaluruPageFrame
        eyebrow="For Employers · Bengaluru & India"
        title="Recruitment & Hiring Platform in Bangalore"
        subtitle="Built by SRSB Workforce Solutions Pvt. Ltd. to help hiring teams in Bengaluru and across India post jobs, match candidates on real skills, and manage recruitment pipelines from one workspace."
        primaryCta={{ href: '/employer/welcome', label: 'Explore Employer Platform' }}
        secondaryCta={{ href: '/pricing', label: 'View Hiring Plans' }}
        breadcrumbs={[
          { name: 'Home', href: '/' },
          { name: 'For Employers', href: '/employer/welcome' },
          { name: 'Recruitment Solutions in Bangalore' },
        ]}
      >
        <section aria-labelledby="capabilities-heading" className="space-y-4">
          <h2 id="capabilities-heading" className="text-2xl font-bold tracking-tight text-slate-900">
            Core Recruitment Capabilities
          </h2>
          <div className="grid gap-4 sm:grid-cols-2">
            {CAPABILITIES.map((cap) => (
              <div
                key={cap.title}
                className="rounded-2xl border border-slate-200 bg-white p-6"
              >
                <h3 className="text-base font-bold text-slate-900">{cap.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600">{cap.body}</p>
              </div>
            ))}
          </div>
        </section>

        <section aria-labelledby="fit-heading" className="space-y-4">
          <h2 id="fit-heading" className="text-2xl font-bold tracking-tight text-slate-900">
            Designed for Bengaluru&apos;s Diverse Hiring Teams
          </h2>
          <div className="grid gap-4 lg:grid-cols-3">
            {WORKFLOW_FIT.map((item) => (
              <div
                key={item.segment}
                className="rounded-2xl border border-slate-200 bg-white p-6"
              >
                <h3 className="text-base font-bold text-slate-900">{item.segment}</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600">{item.detail}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-2xl border border-slate-200 bg-white p-6 sm:p-8">
          <h2 className="text-xl font-bold text-slate-900">Ready to streamline hiring?</h2>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-600">
            Compare Starter, Growth, Business, and custom Enterprise plans, or create an employer
            account to post your first opening.
          </p>
          <div className="mt-5 flex flex-wrap gap-3">
            <Link
              href="/employer/register"
              className="inline-flex min-h-10 items-center justify-center rounded-xl bg-[#1522eb] px-5 py-2 text-sm font-semibold text-white no-underline hover:bg-[#1019b8]"
            >
              Register as Employer
            </Link>
            <Link
              href="/pricing"
              className="inline-flex min-h-10 items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-2 text-sm font-semibold text-slate-800 no-underline hover:bg-slate-50"
            >
              Compare Plans &amp; Pricing
            </Link>
            <Link
              href="/support"
              className="inline-flex min-h-10 items-center justify-center rounded-xl border border-slate-200 bg-slate-50 px-5 py-2 text-sm font-semibold text-slate-700 no-underline hover:bg-slate-100"
            >
              Contact Support
            </Link>
          </div>
        </section>
      </BengaluruPageFrame>
    </>
  );
}
