// The viewer: one shared page, or the reason it does not open.

import { useEffect, useMemo, useRef, useState } from "react";
import { Download, FileCode2, FileText, LockKeyhole, Printer } from "lucide-react";
import { ExportTooLarge } from "@/artifactExport";
import { Button } from "@/components/ui/button";
import { MenuItem, MenuPanel, useMenuPanel } from "@/components/ui/menu-panel";
import { Skeleton, SkeletonText } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { atVersion, followsLatest, historyRevoked, pointerVersion, routesFor, versionOf, type Boot, type Reading, type Refusal } from "./boot";
import { blocksFor } from "./blocks";
import { isBundle, sharedSnapshotOf, type Bundle } from "./bundle";
import { exportAsHtml, exportAsMarkdown, exportAsPdf } from "./exportPage";
import { fillsWindow, Page } from "./Page";
import { PageComments } from "./PageComments";
import { ReaderFrame } from "./ReaderFrame";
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
    <article role="status" aria-busy="true" aria-label="Opening the page" className="note-md">
      {title ? <h1 className="font-reading text-note-title font-semibold text-foreground">{title}</h1> : <Skeleton className="h-8 w-3/5 rounded-md" />}
      <SkeletonText lines={4} />
      <Skeleton index={1} className="h-40 w-full rounded-lg" />
      <SkeletonText lines={3} index={2} />
      <span className="sr-only">Opening the page</span>
    </article>
  );
}

/** Hung under the bar, which has no room for a sentence on a phone. */
const EXPORT_ERROR = "absolute top-full right-4 mt-2 rounded-lg border border-border bg-popover px-3 py-2 text-meta text-destructive shadow-lg";

/** The reader's Export menu: files made in this browser, sent nowhere. */
export function ExportMenu({ bundle, article, asset }: { bundle: Bundle; article: () => HTMLElement | null; asset: (sha256: string) => string }) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: 200, height: 12 + 3 * 36 });
  const [state, setState] = useState<"idle" | "working" | "too_large" | "failed">("idle");
  const html = async () => {
    const node = article();
    if (!node) return;
    setState("working");
    try {
      await exportAsHtml(node, bundle, asset);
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
      {state === "too_large" && <p role="alert" className={EXPORT_ERROR}>This page is too large to export as one HTML file.</p>}
      {state === "failed" && <p role="alert" className={EXPORT_ERROR}>Couldn't export the page. Try again.</p>}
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

/**
 * What the reader shows. A boot and its bundle change together, so comments
 * and blocks never pair one version's text with another's hash.
 */
type View = { boot: Reading; bundle: Bundle } | "loading" | "failed";

function Reader({ boot: opened }: { boot: Reading }) {
  const [view, setView] = useState<View>("loading");
  const [revoked, setRevoked] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const checked = useRef(false);
  const shownView = typeof view === "object" ? view : null;
  const boot = shownView?.boot ?? opened;
  const routes = routesFor(boot, window.location.pathname);
  const bundle: Bundle | "failed" | null = shownView?.bundle ?? (view === "failed" ? "failed" : null);
  const blocks = useMemo(() => (shownView ? blocksFor(shownView.boot, window.location.pathname, sharedSnapshotOf(shownView.bundle)) : null), [shownView]);
  // One machine loads every version, the first included. `shown` is the
  // version on screen, `wanted` the one loading, `ticket` the newest load: a
  // load commits only while its ticket is the newest, so a late answer, a
  // superseded version or a version a restore made obsolete never lands.
  // `asked` does the same for pointer checks, so only the newest one counts.
  const machine = useRef({ shown: null as string | null, wanted: null as string | null, ticket: 0, asked: 0 });
  const pinned = !followsLatest(opened);
  const load = useRef((target: Reading, hide: boolean) => {
    const m = machine.current;
    const ticket = (m.ticket += 1);
    m.wanted = versionOf(target);
    if (hide) {
      m.shown = null;
      setView("loading");
    }
    const settle = (value: Bundle | null) => {
      if (ticket !== m.ticket) return;
      m.wanted = null;
      if (value) {
        m.shown = versionOf(target);
        setView({ boot: target, bundle: value });
      } else if (m.shown === null) {
        // Nothing on screen: say so. The next check tries again.
        setView("failed");
      }
    };
    fetchBundle(routesFor(target, window.location.pathname).bundle).then(settle, () => settle(null));
  });
  const stop = useRef(() => {
    const m = machine.current;
    m.ticket += 1;
    m.wanted = null;
    setRevoked(true);
  });
  useEffect(() => {
    load.current(opened, false);
    const m = machine.current;
    return () => {
      m.ticket += 1;
      m.asked += 1;
    };
  }, [opened]);
  // A cached page can outlive a republish or a revoked link: purges reach new
  // requests only. The uncached pointer is asked every REVALIDATE_MS while the
  // tab is visible, when it comes back, and once when an image misses.
  const ask = useRef<() => void>(() => {});
  useEffect(() => {
    const pointerRoute = routesFor(opened, window.location.pathname).pointer;
    ask.current = () => {
      const check = async () => {
        const m = machine.current;
        const id = (m.asked += 1);
        const response = await fetch(pointerRoute, { cache: "no-store", credentials: "same-origin" });
        if (id !== m.asked) return;
        if (REVOKED.has(response.status)) return stop.current();
        if (!response.ok) return;
        const pointer: unknown = await response.json();
        if (id !== m.asked) return;
        if (pinned) {
          // History stays where it is, while the reader may still read it.
          if (historyRevoked(opened, pointer)) stop.current();
          return;
        }
        const target = pointerVersion(pointer);
        if (target === null) return;
        if (target === m.shown) {
          // Already on screen (a restore, or nothing moved): drop any load for another version.
          if (m.wanted !== null) {
            m.ticket += 1;
            m.wanted = null;
          }
          return;
        }
        if (target === m.wanted) return;
        // A private reader without history may no longer read the version on screen: hide it while the new one loads.
        const lost = opened.mode === "private" && (pointer as { allow_history?: unknown }).allow_history === false;
        load.current(atVersion(opened, target), lost && m.shown !== null);
      };
      // Offline, or the server failed: the page stays.
      void check().catch(() => {});
    };
  }, [opened, pinned]);
  useEffect(() => {
    const node = content.current;
    if (!node || pinned) return;
    const missed = (event: Event) => {
      if (!(event.target instanceof HTMLImageElement) || checked.current) return;
      checked.current = true;
      ask.current();
    };
    node.addEventListener("error", missed, true);
    return () => node.removeEventListener("error", missed, true);
  }, [pinned, view]);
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
  const linkName = boot.mode === "public" ? /^\/(p\/[^/]+)/.exec(window.location.pathname)?.[1] : followsLatest(boot) ? `a/${boot.artifactId}` : undefined;
  const pagePath = /^\/p\/[^/]+/.exec(window.location.pathname)?.[0] ?? "/";
  if (boot.mode === "public" && boot.embed === true) {
    return (
      <div ref={content} className="mx-auto flex min-h-dvh max-w-3xl flex-col gap-4 px-5 py-6">
        {bundle === null ? <PageSkeleton title={boot.title} /> : <Page bundle={bundle} asset={routes.asset} blocks={blocks} linkName={linkName} embedded publicLink />}
        <footer className="mt-auto flex justify-end border-t border-border pt-3 text-meta text-muted-foreground">
          <a href={pagePath} target="_blank" rel="noopener noreferrer" className="hover:text-foreground">
            Open in Bridge
          </a>
        </footer>
      </div>
    );
  }
  const fills = bundle !== null && fillsWindow(bundle, blocks);
  const exportMenu = bundle !== null && <ExportMenu bundle={bundle} asset={routes.asset} article={() => content.current?.querySelector("article") ?? null} />;
  const report = boot.mode === "public" && (
    <a className="px-2 text-meta text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" href={`${pagePath === "/" ? "" : pagePath}/report`}>
      Report
    </a>
  );
  // A page that fills the window has no foot to scroll to: Report moves to the bar.
  const footer = !fills && (
    <footer data-comment-skip="" className="mt-auto flex items-center justify-between border-t border-border pt-4 text-meta text-muted-foreground print:hidden">
      <span>Shared from Bridge</span>
      {report}
    </footer>
  );
  // What stands above a filling block, for its height: the bar, then a line on a public page or an earlier version.
  const chrome = older ? "[--page-chrome:6rem]" : boot.mode === "public" ? "[--page-chrome:5rem]" : "[--page-chrome:3rem]";
  return (
    <div ref={content} className={cn("flex min-h-dvh flex-col", chrome)}>
      {bundle !== null && boot.mode === "private" && followsLatest(boot) ? (
        // Comments are on the latest version only: an older one's text may not have the quotes.
        <PageComments artifactId={boot.artifactId} version={boot.version} title={bundle.title} fills={fills} actions={exportMenu} footer={footer}>
          <Page bundle={bundle} asset={routes.asset} blocks={blocks} linkName={linkName} />
        </PageComments>
      ) : (
        <ReaderFrame title={bundle?.title ?? ""} fills={fills} actions={<>{fills && report}{exportMenu}</>} footer={footer}>
          {older && (
            <p role="status" className={cn("text-ui text-muted-foreground", fills ? "flex h-12 shrink-0 items-center gap-1 border-b border-border px-4" : "rounded-lg border border-border px-3 py-2")}>
              You're reading an earlier version.{" "}
              <a className="text-foreground underline" href={`/a/${boot.artifactId}`}>
                Open the latest
              </a>
            </p>
          )}
          {bundle === null ? <PageSkeleton title={boot.title} /> : <Page bundle={bundle} asset={routes.asset} blocks={blocks} linkName={linkName} publicLink={boot.mode === "public"} />}
        </ReaderFrame>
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
  if (boot.mode === "report") return <Report title={boot.title} siteKey={boot.siteKey} />;
  if (boot.mode === "public" || boot.mode === "private") return <Reader boot={boot} />;
  return <Notice {...REFUSALS[boot.mode]}>{boot.canRequest && boot.artifactId && <RequestAccess artifactId={boot.artifactId} />}</Notice>;
}
