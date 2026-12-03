import type { Metadata } from 'next';
import type { JobDetail } from '@careerbridge/shared';
import { SOCIAL_LINKS, SUPPORT_EMAIL } from './social-links';

export const SITE_URL = (
  process.env.NEXT_PUBLIC_SITE_URL || 'https://www.srsbcareerbridge.com'
).replace(/\/$/, '');

export const SITE_NAME = 'SRSB CareerBridge';
export const COMPANY_LEGAL_NAME = 'SRSB Workforce Solutions Pvt. Ltd.';
export const DEFAULT_OG_IMAGE = '/srsb-logo.png';

export const NOINDEX_METADATA: Metadata = {
  robots: {
    index: false,
    follow: false,
    googleBot: {
      index: false,
      follow: false,
    },
  },
};

export function canonicalUrl(path: string): string {
  const clean = path.startsWith('/') ? path : `/${path}`;
  return clean === '/' ? `${SITE_URL}/` : `${SITE_URL}${clean.replace(/\/+$/, '')}`;
}

export type PageMetadataInput = {
  title: string;
  description: string;
  path: string;
  keywords?: string[];
  ogImage?: string;
  index?: boolean;
  follow?: boolean;
  type?: 'website' | 'article';
};

export function buildPageMetadata(input: PageMetadataInput): Metadata {
  const url = canonicalUrl(input.path);
  const image = input.ogImage || DEFAULT_OG_IMAGE;
  const allowIndex = input.index !== false;
  const allowFollow = input.follow !== undefined ? input.follow : allowIndex;

  return {
    title: input.title,
    description: input.description,
    ...(input.keywords?.length ? { keywords: input.keywords } : {}),
    alternates: {
      canonical: url,
    },
    robots: {
      index: allowIndex,
      follow: allowFollow,
      googleBot: { index: allowIndex, follow: allowFollow },
    },
    openGraph: {
      type: input.type || 'website',
      siteName: SITE_NAME,
      title: input.title,
      description: input.description,
      url,
      locale: 'en_IN',
      images: [{ url: image, alt: `${SITE_NAME} — ${input.title}` }],
    },
    twitter: {
      card: 'summary_large_image',
      title: input.title,
      description: input.description,
      images: [image],
    },
  };
}

export function organizationJsonLd() {
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: SITE_NAME,
    legalName: COMPANY_LEGAL_NAME,
    url: `${SITE_URL}/`,
    logo: `${SITE_URL}/srsb-logo.png`,
    email: SUPPORT_EMAIL,
    areaServed: [
      { '@type': 'City', name: 'Bengaluru' },
      { '@type': 'Country', name: 'India' },
    ],
    sameAs: [SOCIAL_LINKS.facebook, SOCIAL_LINKS.instagram, SOCIAL_LINKS.linkedin],
    contactPoint: [
      {
        '@type': 'ContactPoint',
        contactType: 'customer support',
        email: SUPPORT_EMAIL,
        areaServed: 'IN',
        availableLanguage: ['English'],
      },
    ],
  };
}

export function websiteJsonLd() {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: SITE_NAME,
    url: `${SITE_URL}/`,
    inLanguage: 'en-IN',
    potentialAction: {
      '@type': 'SearchAction',
      target: {
        '@type': 'EntryPoint',
        urlTemplate: `${SITE_URL}/jobs?q={search_term_string}`,
      },
      'query-input': 'required name=search_term_string',
    },
  };
}

export function breadcrumbJsonLd(items: Array<{ name: string; path: string }>) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      name: item.name,
      item: canonicalUrl(item.path),
    })),
  };
}

function mapEmploymentType(jobType: string | null | undefined): string | undefined {
  const key = String(jobType || '').toUpperCase().trim();
  if (key === 'FULL_TIME' || key === 'FULL-TIME') return 'FULL_TIME';
  if (key === 'PART_TIME' || key === 'PART-TIME') return 'PART_TIME';
  if (key === 'CONTRACT' || key === 'FREELANCE') return 'CONTRACTOR';
  if (key === 'INTERNSHIP' || key === 'INTERN') return 'INTERN';
  return undefined;
}

/**
 * Google JobPosting JSON-LD for genuine, published public jobs only.
 * Returns null if the job is not PUBLISHED or lacks required title/company/description.
 * Never invents missing salary, address, datePosted, or employmentType.
 */
export function jobPostingJsonLd(job: JobDetail) {
  if (String(job.status || '').toUpperCase() !== 'PUBLISHED') return null;
  if (!job.title?.trim() || !job.companyName?.trim() || !job.description?.trim()) return null;

  const isRemote = String(job.workMode || '').toUpperCase() === 'REMOTE';
  const postedDate = job.publishedAt ? new Date(job.publishedAt) : null;
  const datePosted =
    postedDate && !Number.isNaN(postedDate.getTime()) ? postedDate.toISOString() : undefined;
  const employmentType = mapEmploymentType(job.jobType);

  const schema: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title: job.title.trim(),
    description: job.description.trim(),
    ...(datePosted ? { datePosted } : {}),
    ...(employmentType ? { employmentType } : {}),
    hiringOrganization: {
      '@type': 'Organization',
      name: job.companyName.trim(),
    },
    identifier: {
      '@type': 'PropertyValue',
      name: SITE_NAME,
      value: job.id,
    },
    url: canonicalUrl(`/jobs/${job.id}`),
    directApply: true,
    ...(job.category ? { industry: job.category } : {}),
    ...(job.requiredSkills?.length ? { skills: job.requiredSkills.join(', ') } : {}),
  };

  if (isRemote) {
    schema.jobLocationType = 'TELECOMMUTE';
    schema.applicantLocationRequirements = {
      '@type': 'Country',
      name: 'India',
    };
  }

  if (job.city?.trim()) {
    schema.jobLocation = {
      '@type': 'Place',
      address: {
        '@type': 'PostalAddress',
        addressLocality: job.city.trim(),
        addressCountry: 'IN',
      },
    };
  }

  // Only include baseSalary when genuine salary values are provided by the employer.
  const min = typeof job.salaryMin === 'number' && job.salaryMin > 0 ? job.salaryMin : null;
  const max = typeof job.salaryMax === 'number' && job.salaryMax > 0 ? job.salaryMax : null;
  if (min !== null || max !== null) {
    schema.baseSalary = {
      '@type': 'MonetaryAmount',
      currency: 'INR',
      value: {
        '@type': 'QuantitativeValue',
        ...(min !== null ? { minValue: min } : {}),
        ...(max !== null ? { maxValue: max } : {}),
        unitText: 'YEAR',
      },
    };
  }

  return schema;
}

export function faqPageJsonLd(items: Array<{ question: string; answer: string }>) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: item.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: item.answer,
      },
    })),
  };
}

export function articleJsonLd(input: {
  title: string;
  description: string;
  path: string;
  publishedAt: string;
  updatedAt?: string;
  authorName?: string;
  image?: string;
}) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: input.title,
    description: input.description,
    url: canonicalUrl(input.path),
    image: canonicalUrl(input.image || DEFAULT_OG_IMAGE),
    datePublished: input.publishedAt,
    dateModified: input.updatedAt || input.publishedAt,
    author: {
      '@type': 'Organization',
      name: input.authorName || SITE_NAME,
    },
    publisher: {
      '@type': 'Organization',
      name: COMPANY_LEGAL_NAME,
      logo: {
        '@type': 'ImageObject',
        url: `${SITE_URL}/srsb-logo.png`,
      },
    },
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': canonicalUrl(input.path),
    },
  };
}
