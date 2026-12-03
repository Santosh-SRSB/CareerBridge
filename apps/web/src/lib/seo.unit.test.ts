import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { JobDetail } from '@careerbridge/shared';
import {
  buildPageMetadata,
  canonicalUrl,
  jobPostingJsonLd,
  organizationJsonLd,
  websiteJsonLd,
} from './seo';
import { unwrapApiData } from './server-jobs';
import { BLOG_POSTS, getPublishedBlogPostBySlug, getPublishedBlogPosts } from '../data/blog-posts';

describe('SEO helpers', () => {
  it('builds canonical URLs on preferred www domain without trailing slash on subpaths', () => {
    assert.equal(canonicalUrl('/'), 'https://www.srsbcareerbridge.com/');
    assert.equal(canonicalUrl('/jobs'), 'https://www.srsbcareerbridge.com/jobs');
    assert.equal(canonicalUrl('/jobs/'), 'https://www.srsbcareerbridge.com/jobs');
    assert.equal(canonicalUrl('pricing'), 'https://www.srsbcareerbridge.com/pricing');
  });

  it('builds metadata with canonical, OpenGraph, and Twitter fields', () => {
    const meta = buildPageMetadata({
      title: 'Jobs in Bangalore',
      description: 'Find verified jobs in Bengaluru.',
      path: '/jobs',
    });
    assert.equal(meta.alternates?.canonical, 'https://www.srsbcareerbridge.com/jobs');
    assert.equal(meta.openGraph?.url, 'https://www.srsbcareerbridge.com/jobs');
    assert.equal((meta.robots as { index?: boolean })?.index, true);
  });

  it('supports noindex, follow metadata cleanly for expired jobs', () => {
    const meta = buildPageMetadata({
      title: 'Expired job',
      description: 'No longer accepting applications.',
      path: '/jobs/old-1',
      index: false,
      follow: true,
    });
    const robots = meta.robots as { index?: boolean; follow?: boolean };
    assert.equal(robots?.index, false);
    assert.equal(robots?.follow, true);
  });

  it('emits valid Organization and WebSite JSON-LD with accurate company details', () => {
    const org = organizationJsonLd();
    assert.equal(org['@type'], 'Organization');
    assert.equal(org.legalName, 'SRSB Workforce Solutions Pvt. Ltd.');
    const site = websiteJsonLd();
    assert.equal(site['@type'], 'WebSite');
    assert.equal(site.url, 'https://www.srsbcareerbridge.com/');
  });

  it('emits JobPosting JSON-LD only for PUBLISHED jobs and omits salary when absent', () => {
    const publishedJob: JobDetail = {
      id: 'job-123',
      title: 'Full Stack Developer',
      companyName: 'Acme Tech',
      city: 'Bengaluru',
      salaryMin: null,
      salaryMax: null,
      jobType: 'FULL_TIME',
      category: 'IT & Software',
      requiredSkills: ['React', 'Node.js'],
      preferredSkills: [],
      workMode: 'HYBRID',
      publishedAt: '2026-12-01T10:00:00.000Z',
      description: 'Build web applications with React and Node.js.',
      experience: '1-3 years',
      benefits: null,
      status: 'PUBLISHED',
      applied: false,
    };

    const schema = jobPostingJsonLd(publishedJob);
    assert.ok(schema);
    assert.equal(schema['@type'], 'JobPosting');
    assert.equal(schema.title, 'Full Stack Developer');
    assert.equal('baseSalary' in schema, false);

    const closed = jobPostingJsonLd({ ...publishedJob, status: 'CLOSED' });
    assert.equal(closed, null);

    const withSalary = jobPostingJsonLd({ ...publishedJob, salaryMin: 600000, salaryMax: 1200000 });
    assert.ok(withSalary && 'baseSalary' in withSalary);

    const minimal = jobPostingJsonLd({
      ...publishedJob,
      jobType: '',
      publishedAt: null,
      city: '',
    });
    assert.ok(minimal);
    assert.equal('employmentType' in minimal, false);
    assert.equal('datePosted' in minimal, false);
    assert.equal('jobLocation' in minimal, false);
  });

  it('unwraps CareerBridge API envelopes and raw payloads', () => {
    const wrapped = unwrapApiData<{ items: string[]; total: number }>({
      success: true,
      data: { items: ['a'], total: 1 },
    });
    assert.deepEqual(wrapped, { items: ['a'], total: 1 });

    const raw = unwrapApiData<{ items: string[] }>({ items: ['b'] });
    assert.deepEqual(raw, { items: ['b'] });
  });

  it('keeps draft blog posts unpublished and inaccessible by slug', () => {
    assert.equal(BLOG_POSTS.length, 6);
    assert.equal(getPublishedBlogPosts().length, 0);
    assert.equal(getPublishedBlogPostBySlug(BLOG_POSTS[0].slug), null);
  });
});
