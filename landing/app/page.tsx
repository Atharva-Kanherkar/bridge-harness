import type { Metadata } from "next";
import FeatureScroll from "./components/FeatureScroll";
import Faq from "./components/Faq";
import HarnessGrid from "./components/HarnessGrid";
import HeroBackdrop from "./components/HeroBackdrop";
import AppDemo from "./components/AppDemo";
import ActionButton from "./components/ActionButton";
import { pageMetadata, softwareApplicationJsonLd } from "./content/seo";
import { latestReleaseUrl } from "./content/site";
import DownloadButtons from "./components/DownloadButtons";
import GithubButton from "./components/GithubButton";
import SiteFooter from "./components/SiteFooter";
import SiteHeader from "./components/SiteHeader";
import OmarchyPromo from "./components/omarchy/OmarchyPromo";

export const metadata: Metadata = pageMetadata("/");

export default function Home() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(softwareApplicationJsonLd()).replace(/</g, "\\u003c") }}
      />
      <SiteHeader />

      <main className="relative overflow-hidden border-b border-border">
        <HeroBackdrop />

        <div className="relative w-full px-4 pb-16 pt-10 sm:px-6 sm:pb-20 sm:pt-14">
          <div className="mx-auto w-full max-w-[780px] text-center">
            {/* omarchy.org's bordered announcement line. Claims only what ships: theme and font sync. */}
            <p
              style={{ "--i": 0 } as React.CSSProperties}
              className="enter mb-7 hidden items-center gap-2 border border-border-card px-3 py-1.5 font-mono text-[12px] text-muted-foreground omarchy:inline-flex"
            >
              <span aria-hidden="true" className="size-2 bg-primary" />
              Made for Omarchy: Bridge takes its colors and font from your theme
            </p>
            <h1
              style={{ "--i": 0 } as React.CSSProperties}
              className="enter font-display text-[2rem] font-semibold leading-[1.08] tracking-[-0.03em] text-foreground sm:text-[2.75rem]"
            >
              The last coding agent
              <br className="hidden sm:inline" /> you&rsquo;ll ever need.
            </h1>

            <p style={{ "--i": 1 } as React.CSSProperties} className="enter mx-auto mt-5 max-w-2xl text-[15.5px] leading-7 text-muted-foreground">
              Claude Code, Codex, Cursor, and OpenCode, running as one team in one window.
            </p>

            <div style={{ "--i": 2 } as React.CSSProperties} className="enter mt-8 flex flex-col items-center justify-center gap-4 sm:flex-row">
              <DownloadButtons />
              <GithubButton />
            </div>
          </div>

          <div style={{ "--i": 3 } as React.CSSProperties} className="enter mt-10 sm:mt-12">
            <AppDemo />
          </div>
        </div>
      </main>

      <HarnessGrid />
      <FeatureScroll />
      <section className="border-t border-border">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-center gap-6 px-6 py-20">
          <DownloadButtons />
          <ActionButton href={latestReleaseUrl} label="Latest stable release" external />
        </div>
      </section>

      <Faq />
      <SiteFooter />
      <OmarchyPromo />
    </div>
  );
}
