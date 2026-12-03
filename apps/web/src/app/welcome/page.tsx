import type { Metadata } from 'next';
import { CandidateWelcomeLanding } from '@/components/landing/CandidateWelcomeLanding';
import { JsonLd } from '@/components/seo/JsonLd';
import { breadcrumbJsonLd, buildPageMetadata } from '@/lib/seo';

export const metadata: Metadata = buildPageMetadata({
  title: 'Candidate Career Platform – Career Passport, AI Resume Checker & Mock Interviews',
  description:
    'Create your free Career Passport, run ATS resume analysis, practice AI mock interviews, and apply to verified jobs in Bangalore and across India.',
  path: '/welcome',
  keywords: [
    'Career Passport',
    'AI resume checker',
    'ATS resume analysis',
    'AI mock interview platform',
    'fresher jobs in Bangalore',
    'skill assessment India',
  ],
});

const crumbs = breadcrumbJsonLd([
  { name: 'Home', path: '/' },
  { name: 'For Candidates', path: '/welcome' },
]);

/** Public candidate welcome — distinct UI from the employer landing. */
export default function CandidateWelcomePage() {
  return (
    <>
      <JsonLd data={crumbs} />
      <CandidateWelcomeLanding />
    </>
  );
}
