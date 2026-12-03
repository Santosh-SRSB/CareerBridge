import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { BengaluruPageFrame } from '@/components/seo/BengaluruPageFrame';
import { JsonLd } from '@/components/seo/JsonLd';
import { getPublishedBlogPostBySlug, getPublishedBlogPosts } from '@/data/blog-posts';
import { articleJsonLd, breadcrumbJsonLd, buildPageMetadata } from '@/lib/seo';

type PageProps = {
  params: Promise<{ slug: string }>;
};

export const dynamicParams = false;

export function generateStaticParams() {
  return getPublishedBlogPosts().map((post) => ({ slug: post.slug }));
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const post = getPublishedBlogPostBySlug(slug);
  if (!post) {
    return buildPageMetadata({
      title: 'Guide Not Available',
      description: 'This guide is not currently published.',
      path: `/blog/${slug}`,
      index: false,
      follow: false,
    });
  }

  return buildPageMetadata({
    title: post.title,
    description: post.description,
    path: `/blog/${post.slug}`,
    keywords: post.keywords,
    type: 'article',
  });
}

export default async function BlogPostPage({ params }: PageProps) {
  const { slug } = await params;
  const post = getPublishedBlogPostBySlug(slug);

  // Never expose unpublished drafts or unknown slugs.
  if (!post) {
    notFound();
  }

  const schema = articleJsonLd({
    title: post.title,
    description: post.description,
    path: `/blog/${post.slug}`,
    publishedAt: post.publishedAt,
    updatedAt: post.updatedAt,
  });

  const crumbs = breadcrumbJsonLd([
    { name: 'Home', path: '/' },
    { name: 'Guides', path: '/blog' },
    { name: post.title, path: `/blog/${post.slug}` },
  ]);

  return (
    <>
      <JsonLd data={schema} />
      <JsonLd data={crumbs} />
      <BengaluruPageFrame
        eyebrow={`${post.category} · ${post.readingTimeMinutes} min read`}
        title={post.title}
        subtitle={post.description}
        primaryCta={
          post.audience === 'employer'
            ? { href: '/employer/welcome', label: 'Explore Employer Platform' }
            : { href: '/jobs', label: 'Browse Open Jobs' }
        }
        breadcrumbs={[
          { name: 'Home', href: '/' },
          { name: 'Guides', href: '/blog' },
          { name: post.title },
        ]}
      >
        <article className="mx-auto max-w-3xl space-y-8 rounded-2xl border border-slate-200 bg-white p-6 sm:p-10">
          <p className="text-xs font-medium text-slate-500">
            Published {post.publishedAt}
            {post.updatedAt ? ` · Updated ${post.updatedAt}` : ''}
          </p>

          {post.sections.map((section) => (
            <section key={section.heading} className="space-y-3">
              <h2 className="text-xl font-bold text-slate-900">{section.heading}</h2>
              {section.paragraphs.map((paragraph) => (
                <p key={paragraph.slice(0, 40)} className="text-sm leading-7 text-slate-700">
                  {paragraph}
                </p>
              ))}
              {section.bullets?.length ? (
                <ul className="list-disc space-y-1.5 pl-5 text-sm leading-6 text-slate-700">
                  {section.bullets.map((bullet) => (
                    <li key={bullet.slice(0, 40)}>{bullet}</li>
                  ))}
                </ul>
              ) : null}
            </section>
          ))}

          {post.relatedLinks.length ? (
            <div className="border-t border-slate-100 pt-6">
              <h3 className="text-sm font-bold uppercase tracking-wide text-slate-900">
                Related on CareerBridge
              </h3>
              <div className="mt-3 flex flex-wrap gap-3">
                {post.relatedLinks.map((link) => (
                  <Link
                    key={link.href}
                    href={link.href}
                    className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-2 text-sm font-semibold text-[#1522eb] no-underline hover:border-[#1522eb]"
                  >
                    {link.label} →
                  </Link>
                ))}
              </div>
            </div>
          ) : null}
        </article>
      </BengaluruPageFrame>
    </>
  );
}
