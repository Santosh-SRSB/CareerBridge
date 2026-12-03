import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { CandidateTheme } from '@/components/CandidateTheme';
import { buildPageMetadata } from '@/lib/seo';

export const metadata: Metadata = buildPageMetadata({
  title: 'Candidate & Employer Stories',
  description:
    'Read verified feedback from job seekers and hiring teams using SRSB CareerBridge across Bengaluru and India.',
  path: '/testimonials',
});

export default function Layout({ children }: { children: ReactNode }) {
  return <CandidateTheme>{children}</CandidateTheme>;
}
