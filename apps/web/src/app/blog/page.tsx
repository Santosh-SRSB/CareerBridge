import type { Metadata } from 'next';
import Link from 'next/link';
import { BengaluruPageFrame } from '@/components/seo/BengaluruPageFrame';
import { JsonLd } from '@/components/seo/JsonLd';
import { getPublishedBlogPosts } from '@/data/blog-posts';
import { breadcrumbJsonLd, buildPageMetadata } from '@/lib/seo';

export function generateMetadata(): Metadata {
  const published = getPublishedBlogPosts();
  return buildPageMetadata({
    title: 'Career & Hiring Guides',
    description:
      'Practical career preparation, ATS resume advice, interview guides, and recruitment insights for candidates and employers in Bangalore and across India.',
    path: '/blog',
    // Keep /blog out of search results until at least one article is reviewed and published.
    index: published.length > 0,
    follow: true,
  });
}

const crumbs = breadcrumbJsonLd([
  { name: 'Home', path: '/' },
  { name: 'Career & Hiring Guides', path: '/blog' },
]);

export default function BlogIndexPage() {
  const posts = getPublishedBlogPosts();

  return (
    <>
      <JsonLd data={crumbs} />
      <BengaluruPageFrame
        eyebrow="CareerBridge Guides"
        title="Career & Hiring Guides"
        subtitle="Practical, people-first guides on job search strategy, ATS resumes, interview preparation, and modern hiring across Bengaluru and India."
        primaryCta={{ href: '/jobs', label: 'Browse Open Jobs' }}
        secondaryCta={{ href: '/welcome', label: 'Explore Candidate Tools' }}
        breadcrumbs={[
          { name: 'Home', href: '/' },
          { name: 'Guides' },
        ]}
      >
        {posts.length === 0 ? (
          <section className="rounded-2xl border border-slate-200 bg-white p-8 text-center">
            <h2 className="text-xl font-bold text-slate-900">Guides are being reviewed</h2>
            <p className="mx-auto mt-2 max-w-xl text-sm leading-relaxed text-slate-600">
              Our editorial team is reviewing upcoming career and recruitment guides. In the
              meantime, explore live openings in Bangalore or try CareerBridge&apos;s free Career
              Passport and AI practice tools.
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Link
                href="/jobs-in-bangalore"
                className="inline-flex min-h-10 items-center justify-center rounded-xl bg-[#1522eb] px-5 py-2 text-sm font-semibold text-white no-underline hover:bg-[#1019b8]"
              >
                Jobs in Bangalore
              </Link>
              <Link
                href="/employer/welcome"
                className="inline-flex min-h-10 items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-2 text-sm font-semibold text-slate-800 no-underline hover:bg-slate-50"
              >
                For Employers
              </Link>
            </div>
          </section>
        ) : (
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {posts.map((post) => (
              <article
                key={post.slug}
                className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-6"
              >
                <div>
                  <p className="text-xs font-bold uppercase tracking-wide text-[#1522eb]">
                    {post.category} · {post.readingTimeMinutes} min read
                  </p>
                  <h2 className="mt-2 text-lg font-bold text-slate-900">
                    <Link
                      href={`/blog/${post.slug}`}
                      className="text-slate-900 no-underline hover:text-[#1522eb]"
                    >
                      {post.title}
                    </Link>
                  </h2>
                  <p className="mt-2 text-sm leading-relaxed text-slate-600">{post.description}</p>
                </div>
                <div className="mt-4 pt-3 border-t border-slate-100">
                  <Link
                    href={`/blog/${post.slug}`}
                    className="text-sm font-semibold text-[#1522eb] no-underline hover:underline"
                  >
                    Read guide →
                  </Link>
                </div>
              </article>
            ))}
          </div>
        )}
      </BengaluruPageFrame>
    </>
  );
}
