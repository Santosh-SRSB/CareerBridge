import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { CandidateTheme } from '@/components/CandidateTheme';
import { buildPageMetadata } from '@/lib/seo';

export const metadata: Metadata = buildPageMetadata({
  title: 'Find Jobs in Bangalore & Across India',
  description:
    'Browse verified IT, software developer, fresher, HR, finance, and work-from-home jobs in Bangalore and across India. Filter by city, distance, skills, and salary.',
  path: '/jobs',
  keywords: [
    'jobs in Bangalore',
    'jobs in Bengaluru',
    'fresher jobs in Bangalore',
    'IT jobs in Bangalore',
    'software developer jobs in Bangalore',
    'work from home jobs in Bangalore',
  ],
});

export default function Layout({ children }: { children: ReactNode }) {
  return <CandidateTheme>{children}</CandidateTheme>;
}
