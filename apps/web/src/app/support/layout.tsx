import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { JsonLd } from '@/components/seo/JsonLd';
import { SUPPORT_FAQS } from '@/data/support-faqs';
import { breadcrumbJsonLd, buildPageMetadata, faqPageJsonLd } from '@/lib/seo';

export const metadata: Metadata = buildPageMetadata({
  title: 'Support & Frequently Asked Questions',
  description:
    'Get help with CareerBridge candidate accounts, Career Passport, ATS resume scores, job applications, and employer hiring tools.',
  path: '/support',
});

const crumbs = breadcrumbJsonLd([
  { name: 'Home', path: '/' },
  { name: 'Support', path: '/support' },
]);

/** Only include the default visible Candidate FAQ tab so structured data strictly matches rendered content. */
const faqSchema = faqPageJsonLd(
  SUPPORT_FAQS.candidate.map((item) => ({ question: item.q, answer: item.a })),
);

export default function SupportLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <JsonLd data={crumbs} />
      <JsonLd data={faqSchema} />
      {children}
    </>
  );
}
