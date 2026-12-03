import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { CandidateTheme } from '@/components/CandidateTheme';
import { buildPageMetadata } from '@/lib/seo';

export const metadata: Metadata = buildPageMetadata({
  title: 'Career & Skill Courses for Job Seekers',
  description:
    'Build job-ready technical and workplace skills to strengthen your Career Passport and prepare for roles in Bangalore and across India.',
  path: '/courses',
});

export default function Layout({ children }: { children: ReactNode }) {
  return <CandidateTheme>{children}</CandidateTheme>;
}
