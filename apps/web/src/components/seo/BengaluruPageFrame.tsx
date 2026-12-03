import type { ReactNode } from 'react';
import Link from 'next/link';
import { HomeFooter } from '@/components/landing/home/HomeFooter';
import { HomeNavbar } from '@/components/landing/home/HomeNavbar';
import '@/components/landing/home/home-landing.css';

type BengaluruPageFrameProps = {
  eyebrow: string;
  title: string;
  subtitle: string;
  primaryCta: { href: string; label: string };
  secondaryCta?: { href: string; label: string };
  breadcrumbs: Array<{ name: string; href?: string }>;
  children: ReactNode;
};

/**
 * Shared public layout frame for Bengaluru SEO landing pages.
 * Uses CareerBridge's existing navbar, footer, and color tokens so design stays consistent.
 */
export function BengaluruPageFrame({
  eyebrow,
  title,
  subtitle,
  primaryCta,
  secondaryCta,
  breadcrumbs,
  children,
}: BengaluruPageFrameProps) {
  return (
    <div className="min-h-screen bg-[#f8fafc] text-slate-900">
      <header className="bg-[#0e1549] text-white">
        <HomeNavbar />
        <div className="mx-auto max-w-6xl px-5 pb-12 pt-6 sm:px-8 sm:pb-16 sm:pt-10">
          <nav aria-label="Breadcrumb" className="mb-5 text-xs text-white/75">
            <ol className="flex flex-wrap items-center gap-2">
              {breadcrumbs.map((crumb, idx) => (
                <li key={crumb.name} className="inline-flex items-center gap-2">
                  {idx > 0 ? <span aria-hidden="true">/</span> : null}
                  {crumb.href ? (
                    <Link href={crumb.href} className="hover:text-white hover:underline">
                      {crumb.name}
                    </Link>
                  ) : (
                    <span className="font-semibold text-white">{crumb.name}</span>
                  )}
                </li>
              ))}
            </ol>
          </nav>

          <p className="text-xs font-bold uppercase tracking-widest text-sky-300">{eyebrow}</p>
          <h1 className="mt-2 max-w-3xl text-3xl font-extrabold tracking-tight text-white sm:text-4xl lg:text-5xl">
            {title}
          </h1>
          <p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-200 sm:text-lg">
            {subtitle}
          </p>

          <div className="mt-7 flex flex-wrap gap-3">
            <Link
              href={primaryCta.href}
              className="inline-flex min-h-11 items-center justify-center rounded-xl bg-[#1522eb] px-6 py-2.5 text-sm font-semibold text-white no-underline transition-colors hover:bg-[#1e31ff]"
            >
              {primaryCta.label}
            </Link>
            {secondaryCta ? (
              <Link
                href={secondaryCta.href}
                className="inline-flex min-h-11 items-center justify-center rounded-xl border border-white/30 bg-white/10 px-6 py-2.5 text-sm font-semibold text-white no-underline transition-colors hover:bg-white/20"
              >
                {secondaryCta.label}
              </Link>
            ) : null}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-12 px-5 py-12 sm:px-8 sm:py-16">
        {children}
      </main>

      <HomeFooter />
    </div>
  );
}
