import type { MetadataRoute } from 'next';
import { getPublishedBlogPosts } from '@/data/blog-posts';
import { SITE_URL } from '@/lib/seo';
import { fetchPublishedJobsForSitemap } from '@/lib/server-jobs';

export const dynamic = 'force-dynamic';

/** Public, indexable routes only (no login, signup, dashboards, drafts, or delete-account). */
const STATIC_ROUTES: MetadataRoute.Sitemap = [
  { url: `${SITE_URL}/`, changeFrequency: 'daily', priority: 1 },
  { url: `${SITE_URL}/jobs`, changeFrequency: 'hourly', priority: 0.9 },
  { url: `${SITE_URL}/jobs-in-bangalore`, changeFrequency: 'daily', priority: 0.9 },
  { url: `${SITE_URL}/fresher-jobs-in-bangalore`, changeFrequency: 'daily', priority: 0.85 },
  { url: `${SITE_URL}/it-jobs-in-bangalore`, changeFrequency: 'daily', priority: 0.85 },
  { url: `${SITE_URL}/recruitment-solutions-bangalore`, changeFrequency: 'weekly', priority: 0.85 },
  { url: `${SITE_URL}/welcome`, changeFrequency: 'weekly', priority: 0.9 },
  { url: `${SITE_URL}/employer/welcome`, changeFrequency: 'weekly', priority: 0.9 },
  { url: `${SITE_URL}/pricing`, changeFrequency: 'weekly', priority: 0.8 },
  { url: `${SITE_URL}/testimonials`, changeFrequency: 'weekly', priority: 0.7 },
  { url: `${SITE_URL}/courses`, changeFrequency: 'weekly', priority: 0.7 },
  { url: `${SITE_URL}/support`, changeFrequency: 'monthly', priority: 0.6 },
  { url: `${SITE_URL}/privacy`, changeFrequency: 'yearly', priority: 0.4 },
  { url: `${SITE_URL}/terms`, changeFrequency: 'yearly', priority: 0.4 },
  { url: `${SITE_URL}/employer/terms`, changeFrequency: 'yearly', priority: 0.4 },
];

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const publishedPosts = getPublishedBlogPosts();
  const blogEntries: MetadataRoute.Sitemap = publishedPosts.length
    ? [
        { url: `${SITE_URL}/blog`, changeFrequency: 'weekly', priority: 0.7 },
        ...publishedPosts.map((post) => ({
          url: `${SITE_URL}/blog/${post.slug}`,
          lastModified: post.updatedAt || post.publishedAt,
          changeFrequency: 'monthly' as const,
          priority: 0.65,
        })),
      ]
    : [];

  const jobs = await fetchPublishedJobsForSitemap();
  const jobEntries: MetadataRoute.Sitemap = jobs.map((job) => ({
    url: `${SITE_URL}/jobs/${job.id}`,
    lastModified: job.updatedAt || job.publishedAt || job.createdAt || new Date(),
    changeFrequency: 'daily',
    priority: 0.7,
  }));

  return [...STATIC_ROUTES, ...blogEntries, ...jobEntries];
}
