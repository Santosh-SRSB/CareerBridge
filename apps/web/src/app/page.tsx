import type { Metadata } from "next";
import { CandidateFeatures } from "@/components/landing/home/CandidateFeatures";
import { ChoosePath } from "@/components/landing/home/ChoosePath";
import { EmployerFeatures } from "@/components/landing/home/EmployerFeatures";
import { HomeFooter } from "@/components/landing/home/HomeFooter";
import { HomeHero } from "@/components/landing/home/HomeHero";
import { HomeStats } from "@/components/landing/home/HomeStats";
import { SignedInHomeRedirect } from "@/components/landing/SignedInHomeRedirect";
import { SupportFab } from "@/components/landing/SupportFab";
import { JsonLd } from "@/components/seo/JsonLd";
import { SITE_NAME, SITE_URL, buildPageMetadata } from "@/lib/seo";
import "@/components/landing/home/home-landing.css";

const HOME_TITLE = "CareerBridge – Find Jobs & Hire Talent in Bangalore, India";
const HOME_DESCRIPTION =
  "Find jobs in Bangalore and across India with CareerBridge. Create your free Career Passport, discover job opportunities, and help employers find the right talent using AI-powered recruitment tools.";

const baseHomeMeta = buildPageMetadata({
  title: HOME_TITLE,
  description: HOME_DESCRIPTION,
  path: "/",
  keywords: [
    "jobs in Bangalore",
    "jobs in Bengaluru",
    "online job portal India",
    "AI recruitment platform",
    "ATS resume checker",
    "Career Passport",
    "hiring platform Bangalore",
  ],
});

export const metadata: Metadata = {
  ...baseHomeMeta,
  title: { absolute: HOME_TITLE },
};

const homePageSchema = {
  "@context": "https://schema.org",
  "@type": "WebPage",
  name: HOME_TITLE,
  description: HOME_DESCRIPTION,
  url: `${SITE_URL}/`,
  inLanguage: "en-IN",
  isPartOf: {
    "@type": "WebSite",
    name: SITE_NAME,
    url: `${SITE_URL}/`,
  },
};

export default function Home() {
  return (
    <div id="top" className="hl-page">
      <JsonLd data={homePageSchema} />
      <SignedInHomeRedirect />
      <HomeHero />
      <main>
        <HomeStats />
        <ChoosePath />
        <CandidateFeatures />
        <EmployerFeatures />
      </main>
      <HomeFooter />
      <SupportFab />
    </div>
  );
}
