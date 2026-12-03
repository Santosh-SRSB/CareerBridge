import type { ReactNode } from 'react';
import { CandidateTheme } from '@/components/CandidateTheme';
import { NOINDEX_METADATA } from '@/lib/seo';

export const metadata = NOINDEX_METADATA;

export default function Layout({ children }: { children: ReactNode }) {
  return <CandidateTheme>{children}</CandidateTheme>;
}
