import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/seo';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: [
          '/dashboard',
          '/passport',
          '/profile',
          '/onboarding',
          '/applications',
          '/notifications',
          '/resume',
          '/resumes',
          '/interviews',
          '/assessments',
          '/ats',
          '/feedback',
          '/login',
          '/register',
          '/verify-otp',
          '/delete-account',
          '/admin',
          '/adminsrsb',
          '/srsbaadmin',
          '/employer/register',
          '/employer/jobs',
          '/employer/candidates',
          '/employer/applications',
          '/employer/billing',
          '/employer/payments',
          '/employer/interviews',
          '/employer/kyc',
          '/employer/profile',
          '/employer/reports',
          '/employer/history',
          '/employer/verify',
          '/api/',
        ],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
