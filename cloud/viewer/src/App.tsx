// The viewer: one shared page, or the reason it does not open.

import { useEffect, useMemo, useRef, useState } from "react";
import { Download, FileCode2, FileText, LockKeyhole, Printer } from "lucide-react";
import { ExportTooLarge } from "@/artifactExport";
import { Button } from "@/components/ui/button";
import { MenuItem, MenuPanel, useMenuPanel } from "@/components/ui/menu-panel";
import { Skeleton, SkeletonText } from "@/components/ui/skeleton";
import { followsLatest, historyRevoked, movedTo, routesFor, type Boot, type Reading, type Refusal } from "./boot";
import { blocksFor } from "./blocks";
import { isBundle, sharedSnapshotOf, type Bundle } from "./bundle";
import { exportAsHtml, exportAsMarkdown, exportAsPdf } from "./exportPage";
import { Page } from "./Page";
import { PageComments } from "./PageComments";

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

/** The reader's Export menu: files made in this browser, sent nowhere. */
export function ExportMenu({ bundle, article }: { bundle: Bundle; article: () => HTMLElement | null }) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: 200, height: 12 + 3 * 36 });
  const [state, setState] = useState<"idle" | "working" | "too_large" | "failed">("idle");
  const html = async () => {
    const node = article();
    if (!node) return;
    setState("working");
    try {
      await exportAsHtml(node, bundle);
      setState("idle");
    } catch (error) {
      setState(error instanceof ExportTooLarge ? "too_large" : "failed");
    }
  };
  const pick = (action: () => void) => () => {
    menu.close();
    action();
  };
  return (
    <div className="flex items-center justify-end gap-3 print:hidden">
      {state === "too_large" && <p role="alert" className="text-meta text-destructive">This page is too large to export as one HTML file.</p>}
      {state === "failed" && <p role="alert" className="text-meta text-destructive">Couldn't export the page. Try again.</p>}
      <Button ref={menu.triggerRef} variant="ghost" size="compact" aria-haspopup="menu" aria-expanded={menu.open} loading={state === "working"} onClick={menu.toggle}>
        <Download aria-hidden="true" />
        Export
      </Button>
      {/* The panel portals into <body>, outside the print:hidden row: it hides itself. */}
      <MenuPanel controller={menu} label="Export" className="print:hidden">
        <MenuItem label="Markdown" leading={<FileText size={14} aria-hidden="true" />} onClick={pick(() => exportAsMarkdown(bundle))} />
        <MenuItem label="HTML" leading={<FileCode2 size={14} aria-hidden="true" />} onClick={pick(() => void html())} />
        <MenuItem label="PDF" leading={<Printer size={14} aria-hidden="true" />} onClick={pick(exportAsPdf)} />
      </MenuPanel>
    </div>
  );
}

/** A version's bundle, or null when it does not load. */
async function fetchBundle(url: string): Promise<Bundle | null> {
  const response = await fetch(url, { credentials: "same-origin" });
  const value: unknown = response.ok ? await response.json() : null;
  return isBundle(value) ? value : null;
}

/** How often an open page asks whether it may still be read: inside the edge cache's 30 seconds. */
export const REVALIDATE_MS = 25_000;
/** Pointer answers that mean the reader lost the page. */
const REVOKED = new Set([401, 403, 404, 410]);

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
  // What is on screen: a boot and its bundle change together, so comments and
  // blocks never pair one version's text with another's hash.
  const [boot, setBoot] = useState(opened);
  const routes = routesFor(boot, window.location.pathname);
  const [bundle, setBundle] = useState<Bundle | "failed" | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const checked = useRef(false);
  const [revoked, setRevoked] = useState(false);
  const blocks = useMemo(() => (bundle && bundle !== "failed" ? blocksFor(boot, window.location.pathname, sharedSnapshotOf(bundle)) : null), [boot, bundle]);
  useEffect(() => {
    let current = true;
    const load = async () => {
      let value: Bundle | null = null;
      try {
        value = await fetchBundle(routesFor(opened, window.location.pathname).bundle);
      } catch {
        // Shown as failed below.
      }
      if (current) setBundle(value ?? "failed");
    };
    void load();
    return () => {
      current = false;
    };
  }, [opened]);
  // A cached page can outlive a republish or a revoked link: purges reach new
  // requests only. The uncached pointer is asked every REVALIDATE_MS while the
  // tab is visible, when it comes back, and once when an image misses. Only the
  // newest check counts, so overlapping checks never roll the page back. A
  // newer version shows only once its bundle loads; a failed load leaves the
  // page as it is and the next check tries again.
  const shown = useRef(opened);
  const asked = useRef(0);
  const pending = useRef<string | null>(null);
  const ask = useRef<() => void>(() => {});
  useEffect(() => {
    shown.current = boot;
  }, [boot]);
  useEffect(() => {
    ask.current = () => {
      const check = async () => {
        const id = (asked.current += 1);
        const response = await fetch(routesFor(shown.current, window.location.pathname).pointer, { cache: "no-store", credentials: "same-origin" });
        if (id !== asked.current) return;
        if (REVOKED.has(response.status)) return setRevoked(true);
        if (!response.ok) return;
        const pointer: unknown = await response.json();
        if (id !== asked.current) return;
        if (historyRevoked(shown.current, pointer)) return setRevoked(true);
        const next = movedTo(shown.current, pointer);
        if (!next || pending.current === next.currentVersion) return;
        pending.current = next.currentVersion;
        try {
          const value = await fetchBundle(routesFor(next, window.location.pathname).bundle);
          if (value && pending.current === next.currentVersion && movedTo(shown.current, { current_version: next.currentVersion })) {
            setBoot(next);
            setBundle(value);
          }
        } finally {
          if (pending.current === next.currentVersion) pending.current = null;
        }
      };
      // Offline, or the server failed: the page stays.
      void check().catch(() => {});
    };
  }, []);
  useEffect(() => {
    const node = content.current;
    if (!node) return;
    const missed = (event: Event) => {
      if (!(event.target instanceof HTMLImageElement) || checked.current || !followsLatest(boot)) return;
      checked.current = true;
      ask.current();
    };
    node.addEventListener("error", missed, true);
    return () => node.removeEventListener("error", missed, true);
  }, [boot]);
  useEffect(() => {
    if (revoked) return;
    const resumed = () => {
      if (document.visibilityState === "visible") ask.current();
    };
    const timer = window.setInterval(resumed, REVALIDATE_MS);
    document.addEventListener("visibilitychange", resumed);
    window.addEventListener("pageshow", resumed);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", resumed);
      window.removeEventListener("pageshow", resumed);
    };
  }, [revoked]);
  if (revoked) return <Notice {...REFUSALS.no_access} />;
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
  const embedded = boot.mode === "public" && boot.embed === true;
  const pagePath = /^\/p\/[^/]+/.exec(window.location.pathname)?.[0] ?? "/";
  return (
    <div ref={content} className={embedded ? "mx-auto flex min-h-dvh max-w-3xl flex-col gap-4 px-5 py-6" : "mx-auto flex min-h-dvh max-w-3xl flex-col gap-6 px-6 py-10 has-[aside[aria-label=Comments]]:lg:max-w-6xl"}>
      {!embedded && bundle !== null && <ExportMenu bundle={bundle} article={() => content.current?.querySelector("article") ?? null} />}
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
        <Page bundle={bundle} asset={routes.asset} blocks={blocks} embedded={embedded} />
      )}
      {embedded ? (
        <footer className="mt-auto flex justify-end border-t border-border pt-3 text-meta text-muted-foreground">
          <a href={pagePath} target="_blank" rel="noopener noreferrer" className="hover:text-foreground">
            Open in Bridge
          </a>
        </footer>
      ) : (
        <footer className="mt-auto border-t border-border pt-4 text-meta text-muted-foreground print:hidden">Shared from Bridge</footer>
      )}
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
  if (boot.mode === "public" || boot.mode === "private") return <Reader boot={boot} />;
  return <Notice {...REFUSALS[boot.mode]}>{boot.canRequest && boot.artifactId && <RequestAccess artifactId={boot.artifactId} />}</Notice>;
}
