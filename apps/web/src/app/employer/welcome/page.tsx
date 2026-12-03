import type { Metadata } from 'next';
import { EmployerWelcomeLanding } from '@/components/landing/EmployerWelcomeLanding';
import { JsonLd } from '@/components/seo/JsonLd';
import { breadcrumbJsonLd, buildPageMetadata } from '@/lib/seo';

export const metadata: Metadata = buildPageMetadata({
  title: 'Recruitment & Hiring Platform for Employers in Bangalore, India',
  description:
    'Post jobs, discover verified candidate profiles, and shortlist faster with AI-powered candidate matching and hiring pipeline tools for teams in Bangalore and across India.',
  path: '/employer/welcome',
  keywords: [
    'recruitment software in Bangalore',
    'hiring platform in Bangalore',
    'AI recruitment software',
    'applicant tracking system India',
    'candidate database platform',
    'post jobs online India',
  ],
});

const crumbs = breadcrumbJsonLd([
  { name: 'Home', path: '/' },
  { name: 'For Employers', path: '/employer/welcome' },
]);

/** Public employer welcome — forest/gold landing (not the old marketing shell). */
export default function EmployerWelcomePage() {
  return (
    <>
      <JsonLd data={crumbs} />
      <EmployerWelcomeLanding />
    </>
  );
}
