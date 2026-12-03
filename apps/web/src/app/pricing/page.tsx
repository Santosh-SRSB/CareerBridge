import type { Metadata } from 'next';
import { EmployerPricingPlans } from '@/components/employer/EmployerPricingPlans';
import { JsonLd } from '@/components/seo/JsonLd';
import { breadcrumbJsonLd, buildPageMetadata } from '@/lib/seo';

export const metadata: Metadata = buildPageMetadata({
  title: 'Employer Pricing & Hiring Plans',
  description:
    'Compare Starter, Growth, Business, and Enterprise hiring plans on SRSB CareerBridge. Concurrent job posts, recruiter seats, and candidate database views for Indian employers.',
  path: '/pricing',
  keywords: [
    'employer hiring plans India',
    'job posting pricing Bangalore',
    'recruitment software pricing India',
    'talent acquisition platform',
  ],
});

const crumbs = breadcrumbJsonLd([
  { name: 'Home', path: '/' },
  { name: 'Employer Pricing', path: '/pricing' },
]);

export default function PublicEmployerPricingPage() {
  return (
    <>
      <JsonLd data={crumbs} />
      <EmployerPricingPlans />
      <p
        style={{
          maxWidth: 920,
          margin: '0 auto 2.5rem',
          padding: '0 1.25rem',
          fontSize: '0.92rem',
          lineHeight: 1.55,
          color: '#475569',
          textAlign: 'center',
        }}
      >
        Active job posts are <strong>concurrent</strong> limits (closing a job frees a slot). Candidate database views
        are per subscription period and do not roll over. Viewing applicants to your own jobs does not use database
        views. Renewal is manual.
      </p>
    </>
  );
}
