// The viewer: one shared page, or the reason it does not open.

import { useEffect, useMemo, useRef, useState } from "react";
import { LockKeyhole } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton, SkeletonText } from "@/components/ui/skeleton";
import { followsLatest, movedTo, routesFor, type Boot, type Reading, type Refusal } from "./boot";
import { blocksFor } from "./blocks";
import { isBundle, sharedSnapshotOf, type Bundle } from "./bundle";
import { Page } from "./Page";
import { PageComments } from "./PageComments";
import { Report } from "./Report";

const REFUSALS: Record<Refusal | "missing", { title: string; detail: string }> = {
  no_access: { title: "You don't have access to this page", detail: "It may have been removed, or it was not shared with you." },
  policy_off: { title: "Shared pages are off", detail: "Your organization turned off shared pages." },
  taken_down: { title: "This page was taken down", detail: "It no longer opens for anyone." },
  unpublished: { title: "This page is not published", detail: "Its owner has not published it yet, or unpublished it." },
  missing: { title: "Page not found", detail: "Check the link and try again." },
};

function Notice({ title, detail, children }: { title: string; detail: string; children?: React.ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center gap-3 px-6 text-center">
      <LockKeyhole size={20} aria-hidden="true" className="text-muted-foreground" />
      <h1 className="text-heading font-semibold">{title}</h1>
      <p className="text-ui text-muted-foreground">{detail}</p>
      {children}
    </main>
  );
}

/**
 * The page's shape while its bundle is on the way: the title the page already
 * knows, then prose bars and a block, in the article's own spacing so nothing
 * jumps when the page lands. It takes over from the same shape in
 * `index.html`, which shows before this script runs, so it appears at once
 * rather than fading in a second time.
 */
function PageSkeleton({ title }: { title: string }) {
  return (
    <article role="status" aria-busy="true" aria-label="Opening the page" className="flex flex-col gap-4 text-message">
      <span className="sr-only">Opening the page</span>
      {title ? <h1 className="text-title font-semibold">{title}</h1> : <Skeleton className="h-8 w-3/5 rounded-md" />}
      <SkeletonText lines={4} />
      <Skeleton index={1} className="h-40 w-full rounded-lg" />
      <SkeletonText lines={3} index={2} />
    </article>
  );
}

type Asked = "idle" | "sending" | "sent" | "recent" | "failed";

function RequestAccess({ artifactId }: { artifactId: string }) {
  const [asked, setAsked] = useState<Asked>("idle");
  const send = async () => {
    setAsked("sending");
    try {
      const response = await fetch(`/api/a/${artifactId}/access-requests`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "viewer" }),
        credentials: "same-origin",
      });
      if (response.status === 409) return window.location.reload();
      setAsked(response.ok ? "sent" : response.status === 429 ? "recent" : "failed");
    } catch {
      setAsked("failed");
    }
  };
  if (asked === "sent") return <p className="text-ui text-muted-foreground">Request sent. You'll get access when the owner approves it.</p>;
  if (asked === "recent") return <p className="text-ui text-muted-foreground">You asked recently. Wait for the owner to answer.</p>;
  return (
    <>
      <Button onClick={() => void send()} disabled={asked === "sending"}>
        Request access
      </Button>
      {asked === "failed" && <p className="text-ui text-destructive">Couldn't send the request. Try again.</p>}
    </>
  );
}

function Reader({ boot: opened }: { boot: Reading }) {
  const [boot, setBoot] = useState(opened);
  const routes = routesFor(boot, window.location.pathname);
  const [bundle, setBundle] = useState<Bundle | "failed" | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const checked = useRef(false);
  const blocks = useMemo(() => (bundle && bundle !== "failed" ? blocksFor(boot, window.location.pathname, sharedSnapshotOf(bundle)) : null), [boot, bundle]);
  useEffect(() => {
    let current = true;
    const load = async () => {
      try {
        const response = await fetch(routes.bundle, { credentials: "same-origin" });
        const value: unknown = response.ok ? await response.json() : null;
        if (current) setBundle(isBundle(value) ? value : "failed");
      } catch {
        if (current) setBundle("failed");
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [routes.bundle]);
  // A cached page can outlive a republish: the first image that fails to load
  // asks a fresh pointer, once, and a newer version takes over.
  useEffect(() => {
    const node = content.current;
    if (!node) return;
    const missed = (event: Event) => {
      if (!(event.target instanceof HTMLImageElement) || checked.current || !followsLatest(boot)) return;
      checked.current = true;
      const check = async () => {
        try {
          const response = await fetch(routes.pointer, { cache: "no-store", credentials: "same-origin" });
          const next = movedTo(boot, response.ok ? await response.json() : null);
          if (next) setBoot(next);
        } catch {
          // Nothing newer to find; the image stays missing.
        }
      };
      void check();
    };
    node.addEventListener("error", missed, true);
    return () => node.removeEventListener("error", missed, true);
  }, [boot, routes.pointer]);
  if (bundle === "failed") {
    return (
      <Notice title="This page didn't load" detail="It may have changed while it was opening.">
        <Button variant="ghost" onClick={() => window.location.reload()}>
          Try again
        </Button>
      </Notice>
    );
  }
  const older = boot.mode === "private" && boot.version !== boot.currentVersion;
  return (
    <div ref={content} className="mx-auto flex min-h-dvh max-w-3xl flex-col gap-6 px-6 py-10 has-[aside[aria-label=Comments]]:lg:max-w-6xl">
      {older && (
        <p role="status" className="rounded-lg border border-border px-3 py-2 text-ui text-muted-foreground">
          You're reading an earlier version.{" "}
          <a className="text-foreground underline" href={`/a/${boot.artifactId}`}>
            Open the latest
          </a>
        </p>
      )}
      {bundle === null ? (
        <PageSkeleton title={boot.title} />
      ) : boot.mode === "private" && followsLatest(boot) ? (
        // Comments are on the latest version only: an older one's text may not have the quotes.
        <PageComments artifactId={boot.artifactId} version={boot.version}>
          <Page bundle={bundle} asset={routes.asset} blocks={blocks} />
        </PageComments>
      ) : (
        <Page bundle={bundle} asset={routes.asset} blocks={blocks} />
      )}
      <footer className="mt-auto flex items-center justify-between border-t border-border pt-4 text-meta text-muted-foreground">
        <span>Shared from Bridge</span>
        {boot.mode === "public" && (
          <a className="underline-offset-2 hover:text-foreground hover:underline" href={`${/^\/p\/[^/]+/.exec(window.location.pathname)?.[0] ?? ""}/report`}>
            Report
          </a>
        )}
      </footer>
    </div>
  );
}

export function App({ boot }: { boot: Boot | null }) {
  useEffect(() => {
    if (boot?.mode === "public" || boot?.mode === "private") document.title = boot.title || "Untitled";
  }, [boot]);
  if (!boot) return <Notice {...REFUSALS.missing} />;
  if (boot.mode === "signed_out") {
    return (
      <Notice title="Sign in to view this page" detail="This page is shared privately. Sign in with the account it was shared with.">
        <Button render={<a href={boot.signIn} />}>Sign in</Button>
      </Notice>
    );
  }
  if (boot.mode === "invite") {
    // Accepting is a POST from this page, so a link preview that only opens the link uses nothing up.
    return (
      <Notice title="You're invited to a Bridge page" detail="Open it to accept the invitation with the account you signed in with.">
        <form method="post" action={window.location.pathname}>
          <Button type="submit">Open the page</Button>
        </form>
      </Notice>
    );
  }
  if (boot.mode === "report") return <Report title={boot.title} siteKey={boot.siteKey} />;
  if (boot.mode === "public" || boot.mode === "private") return <Reader boot={boot} />;
  return <Notice {...REFUSALS[boot.mode]}>{boot.canRequest && boot.artifactId && <RequestAccess artifactId={boot.artifactId} />}</Notice>;
}
