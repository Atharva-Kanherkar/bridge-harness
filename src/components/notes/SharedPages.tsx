// Shared pages in Notes (docs/artifacts.md A5): the sidebar's Shared section,
// the role chip, and the read-only reader for a page this Mac does not have.
// The reader comes from Bridge Cloud on demand and stores nothing. An editor's
// page is a copy on this Mac instead (A5b): the bar above it says so, and a
// copy whose access ended is shown locked, to save or remove.
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, CloudOff, Copy, ExternalLink, FileText, Lock, RotateCw, Trash2 } from "lucide-react";
import { Pin, Pinned } from "../pinIcons";
import { clsx } from "clsx";
import { bridgeApi } from "../../api";
import { onlyHtmlBlock, pieceKeys, splitBundlePieces, themeCode, type BundlePiece } from "../../artifactBundle";
import { isAppArtifactLink, pagesOrigin } from "../../artifactLinks";
import { errorMessage, friendlyError } from "../../errors";
import { relativeTime } from "../../connectorSurface";
import { openInSystemBrowser } from "../../externalLinks";
import { useLatest } from "../../useLatest";
import type { Artifact, ArtifactReading, NotePage, SharedPage } from "../../types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PaneState } from "@/components/ui/pane";
import { RowButton } from "@/components/ui/row";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton, SkeletonRegion, SkeletonText } from "@/components/ui/skeleton";
import { Markdown } from "../Markdown";
import { useDarkTheme } from "../../appearance";
import { assetHash } from "../interactive/blockImages";
import { InteractiveBlock } from "../interactive/InteractiveBlock";
import { PageMode } from "../interactive/PageMode";
import { ReaderAppBlock } from "../interactive/ReaderAppBlock";
import { bridgeStorage } from "../interactive/bridgeStorage";
import { sharedConsent } from "../interactive/stores";
import { blockGuard, guardKey } from "../interactive/guard";
import { useIsolatedPreviews } from "../interactive/useIsolation";
import { parseScene } from "./editor/drawingScene";
import { NoteOutline } from "./NoteOutline";
import { Pill, PrimaryButton } from "./NotesUi";

const SharedTheme = lazy(() => import("../themes/SharedTheme").then(module => ({ default: module.SharedThemeBlock })));
const DrawingPreview = lazy(() => import("./editor/drawingCanvas").then(module => ({ default: module.DrawingPreview })));

/** How often the Shared list re-reads while Notes is open. */
export const SHARED_REFRESH_MS = 60_000;
/** A window focus re-reads it only when the last read is at least this old. */
export const SHARED_FOCUS_MIN_MS = 30_000;

/** List pages one refresh follows at most. A Cloud list page holds up to 50
 *  rows and can come back short with a cursor, and `mine` counts unpublished
 *  artifacts too, so stopping at the first page would drop published ones. */
export const SHARED_LIST_PAGES = 4;

/** Every row of one Shared list, following its cursor up to `SHARED_LIST_PAGES`. */
async function listEvery(filter: "mine" | "shared_with_me"): Promise<Artifact[]> {
  const rows: Artifact[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < SHARED_LIST_PAGES; page += 1) {
    const list = await bridgeApi.listArtifacts(filter, cursor);
    rows.push(...list.artifacts);
    cursor = list.nextCursor ?? null;
    if (!cursor) break;
  }
  return rows;
}

/** How often an open copy of a shared page syncs while the window is focused (A5b). */
export const SHARED_SYNC_MS = 15_000;

/** The core's words when access ended and the copy on this Mac went (`mirror::WIPED`). */
export const isCopyWiped = (detail: string) => /its copy on this Mac was removed/i.test(detail);

/** "just now", "5m ago", "Oct 3". */
function sinceLabel(iso: string | null | undefined): string {
  if (!iso) return "never";
  const age = relativeTime(iso);
  if (!age || age === "now") return "just now";
  return /^\d+[mhd]$/.test(age) ? `${age} ago` : age;
}

/** The core's words for a page that is gone or no longer shared with me
 *  (`shared::GONE`). */
export const isAccessRemoved = (detail: string) => /can no longer open it/i.test(detail);

const ROLE_LABEL: Record<Artifact["viewerRole"], string> = { viewer: "Viewer", commenter: "Commenter", editor: "Editor", owner: "Owner" };
const OWNER_LABEL: Record<Artifact["ownerKind"], string> = { person: "A person's page", team: "A team's page", org: "An organization's page" };

/** Pages of mine that are published right now: the list rows show them as Shared. */
export const SharedPagesContext = createContext<ReadonlySet<string>>(new Set());

export function SharedBadge({ pageId }: { pageId: string }) {
  return useContext(SharedPagesContext).has(pageId) ? <Badge variant="muted" size="sm" className="shrink-0">Shared</Badge> : null;
}

export function RoleChip({ role, publicLink = false }: { role: Artifact["viewerRole"]; publicLink?: boolean }) {
  return <Badge variant="muted" size="sm" className="shrink-0">{publicLink && role === "viewer" ? "Public link" : ROLE_LABEL[role]}</Badge>;
}

type SharedTab = "shared_with_me" | "mine";
const OPEN_KEY = "bridge.notes.sharedOpen";
const readOpen = () => { try { return localStorage.getItem(OPEN_KEY) !== "0"; } catch { return true; } };

/**
 * The sidebar's Shared section: **Shared with me** and **Published by me**.
 * It reads both lists on open, every minute while Notes is open, on a window
 * focus at most every 30 seconds, on every `artifacts/changed`, and on
 * Refresh. `onMine` hears which of my pages are published, for their badge.
 */
export function SharedSection({ activeArtifactId, onOpen, onMine, onRefreshed, refreshMs = SHARED_REFRESH_MS, focusMinMs = SHARED_FOCUS_MIN_MS }: {
  activeArtifactId: string | null;
  onOpen: (artifact: Artifact) => void;
  onMine: (pageIds: ReadonlySet<string>) => void;
  /** Called after a periodic, focus or manual list refresh lands. */
  onRefreshed?: () => void;
  refreshMs?: number;
  focusMinMs?: number;
}) {
  const [open, setOpen] = useState(readOpen);
  const [tab, setTab] = useState<SharedTab>("shared_with_me");
  const [lists, setLists] = useState<Record<SharedTab, Artifact[]> | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const lastRead = useRef(0);
  const ticket = useRef(0);
  const onMineRef = useLatest(onMine);
  const onRefreshedRef = useLatest(onRefreshed);

  const refresh = useCallback(async (notify = false) => {
    const mine = ++ticket.current;
    lastRead.current = Date.now();
    try {
      const [shared, published] = await Promise.all([listEvery("shared_with_me"), listEvery("mine")]);
      if (mine !== ticket.current) return;
      // Cloud's `mine` endpoint returns unpublished artifacts too; only live
      // published ones belong under Published by me and carry the Shared badge.
      const livePublished = published.filter(artifact => Boolean(artifact.currentVersion));
      setLists({ shared_with_me: shared, mine: livePublished });
      setFailure(null);
      onMineRef.current(new Set(livePublished.map(artifact => artifact.pageId)));
      if (notify) onRefreshedRef.current?.();
    } catch (error) {
      if (mine === ticket.current) setFailure(errorMessage(error));
    } finally {
      if (mine === ticket.current) setLoading(false);
    }
  }, [onMineRef, onRefreshedRef]);

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- refresh sets the lists only from Bridge Cloud's answer
    void refresh(false);
    const every = setInterval(() => void refresh(true), refreshMs);
    const onFocus = () => { if (Date.now() - lastRead.current >= focusMinMs) void refresh(true); };
    window.addEventListener("focus", onFocus);
    const unlisten = bridgeApi.onArtifactsChanged(() => void refresh(false));
    return () => {
      clearInterval(every);
      window.removeEventListener("focus", onFocus);
      void unlisten.then(stop => stop());
    };
  }, [refresh, refreshMs, focusMinMs]);

  const toggle = () => setOpen(current => {
    try { localStorage.setItem(OPEN_KEY, current ? "0" : "1"); } catch { /* storage off */ }
    return !current;
  });
  const rows = lists?.[tab] ?? null;

  return <section aria-label="Shared pages" className="shrink-0 border-t border-foreground/8 px-3 pt-2">
    <div className="flex items-center gap-1">
      <Button variant="ghost" aria-expanded={open} onClick={toggle} className="flex-1 justify-start">
        <ChevronRight aria-hidden="true" className={clsx("transition-transform", open && "rotate-90")} />Shared
      </Button>
      {open && <Button variant="ghost" size="icon-compact" aria-label="Refresh shared pages" tooltip="Refresh" loading={loading} onClick={() => { setLoading(true); void refresh(true); }}><RotateCw aria-hidden="true" /></Button>}
    </div>
    {open && <div className="pb-2">
      <Segmented
        label="Shared pages"
        value={tab}
        onChange={setTab}
        options={[{ value: "shared_with_me", label: "With me" }, { value: "mine", label: "Published" }]}
        className="mt-1 flex *:flex-1"
      />
      <ul aria-label={tab === "mine" ? "Published by me" : "Shared with me"} className="m-0 mt-1 max-h-60 list-none space-y-px overflow-y-auto p-0">
        {rows === null && !failure && <li><SkeletonRegion label="Loading shared pages" className="space-y-2 px-2.5 py-2"><Skeleton className="h-3 w-32" /><Skeleton className="h-3 w-24" /></SkeletonRegion></li>}
        {rows === null && failure && <li role="alert" className="px-2.5 py-3 text-meta leading-relaxed text-muted-foreground">{friendlyError(failure, "Shared pages didn't load.")}</li>}
        {rows && !rows.length && <li className="px-2.5 py-3 text-meta leading-relaxed text-muted-foreground">
          {tab === "mine" ? "Nothing published yet. Publish a page from its Share menu." : "Nothing is shared with you yet."}
        </li>}
        {rows?.map(artifact => <li key={artifact.id}>
          <SharedRow artifact={artifact} mine={tab === "mine"} active={artifact.id === activeArtifactId} onOpen={() => onOpen(artifact)} />
        </li>)}
      </ul>
    </div>}
  </section>;
}

function SharedRow({ artifact, mine, active, onOpen }: { artifact: Artifact; mine: boolean; active: boolean; onOpen: () => void }) {
  const title = artifact.title.trim() || "Untitled";
  const meta = [mine ? null : OWNER_LABEL[artifact.ownerKind], artifact.lastPublishedAt ? `Published ${relativeTime(artifact.lastPublishedAt)}` : null].filter(Boolean);
  return <RowButton size="bare" tone="selection" shape="card" active={active} aria-current={active ? "true" : undefined} onClick={onOpen}>
    <span className="block min-w-0 flex-1 px-2.5 py-1.5">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">{title}</span>
        <RoleChip role={artifact.viewerRole} />
      </span>
      {meta.length > 0 && <span className="mt-0.5 block truncate text-meta text-faint">{meta.join(" · ")}</span>}
    </span>
  </RowButton>;
}

// ---------------------------------------------------------------- reader

/** The reading split into Markdown runs and the Notes blocks between them.
 *  `interactive` runs HTML blocks (A9); otherwise they stay static Markdown. */
export function readingParts(markdown: string, interactive = false): BundlePiece[] {
  return splitBundlePieces(markdown, { notices: false, interactive });
}

type ReaderState =
  | { kind: "loading" }
  | { kind: "ready"; reading: ArtifactReading }
  | { kind: "removed" }
  | { kind: "failed"; detail: string };

/**
 * A shared page this Mac does not have, read-only: its current version from
 * Bridge Cloud, with **Duplicate to my space** and **Open in browser**. When
 * the owner stops sharing it, it says so in place.
 */
export function SharedReader({ artifactId, publicLink = false, webUrl, revalidateToken, refreshMs = SHARED_REFRESH_MS, focusMinMs = SHARED_FOCUS_MIN_MS, onOpenArtifact, onDuplicated, onBack, onError }: {
  artifactId: string;
  /** Opened through a public link rather than a grant. */
  publicLink?: boolean;
  /** The link it was opened from, when that was a web link. */
  webUrl?: string;
  /** Bumped when the sidebar list refreshes, so an open reader rechecks access. */
  revalidateToken?: number;
  refreshMs?: number;
  focusMinMs?: number;
  onOpenArtifact?: (url: string) => void;
  onDuplicated: (pageId: string) => void;
  onBack: () => void;
  onError: (message: string) => void;
}) {
  const [state, setState] = useState<ReaderState>({ kind: "loading" });
  const stateKind = useLatest(state.kind);
  const isolated = useIsolatedPreviews();
  const orgs = useReaderOrgs();
  const [copying, setCopying] = useState(false);
  const sheet = useRef<HTMLDivElement>(null);
  const ticket = useRef(0);
  const lastRead = useRef(0);
  const seenRevalidate = useRef(revalidateToken);

  const load = useCallback(async (background = false) => {
    const mine = ++ticket.current;
    lastRead.current = Date.now();
    try {
      const reading = await bridgeApi.readArtifact(artifactId);
      if (mine === ticket.current) setState({ kind: "ready", reading });
    } catch (error) {
      if (mine !== ticket.current) return;
      const detail = errorMessage(error);
      if (isAccessRemoved(detail) || /took this page down/i.test(detail)) {
        setState({ kind: "removed" });
      } else if (!background || stateKind.current !== "ready" || /not published right now/i.test(detail)) {
        setState({ kind: "failed", detail });
      }
    }
  }, [artifactId, stateKind]);

  // A new page remounts the reader (its key), so it starts out loading.
  // Periodic and focus revalidation catches remote revocations and republishes.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- load sets the reading only from Bridge Cloud's answer
    void load(false);
    const every = setInterval(() => {
      if (stateKind.current === "ready" && Date.now() - lastRead.current >= refreshMs) void load(true);
    }, refreshMs);
    const onFocus = () => {
      if (stateKind.current === "ready" && Date.now() - lastRead.current >= focusMinMs) void load(true);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(every);
      window.removeEventListener("focus", onFocus);
    };
  }, [load, refreshMs, focusMinMs, stateKind]);

  useEffect(() => {
    if (revalidateToken === seenRevalidate.current) return;
    seenRevalidate.current = revalidateToken;
    // oxlint-disable-next-line react/set-state-in-effect -- load sets the reading only from Bridge Cloud's answer
    if (stateKind.current === "ready") void load(true);
  }, [revalidateToken, load, stateKind]);

  useEffect(() => {
    const unlisten = bridgeApi.onArtifactsChanged(payload => {
      if (payload.artifactId !== artifactId) return;
      if (payload.reason === "access_revoked" || payload.reason === "deleted" || payload.reason === "takedown") {
        ticket.current += 1;
        setState({ kind: "removed" });
        return;
      }
      void load(true);
    });
    return () => { void unlisten.then(stop => stop()); };
  }, [artifactId, load]);

  const duplicate = async () => {
    setCopying(true);
    try {
      // The copy is the reader's own page, but its blocks are still someone
      // else's: they open paused there too until the reader runs them.
      if (state.kind === "ready" && (orgs === null || fromOutside(state.reading.artifact, orgs))) flagOutsideBlocks(state.reading.markdown);
      const copy = await bridgeApi.duplicateArtifact(artifactId);
      onDuplicated(copy.pageId);
    } catch (error) {
      const detail = errorMessage(error);
      if (isAccessRemoved(detail)) setState({ kind: "removed" });
      else onError(friendlyError(detail, "Bridge couldn't copy this page."));
    } finally {
      setCopying(false);
    }
  };

  if (state.kind === "removed") {
    // Cloud answers "never shared with me" and "no longer shared" alike, so the
    // page's web address stays one click away: there a colleague can ask the
    // owner for access, as the browser does for the same link.
    const origin = pagesOrigin();
    const pageUrl = origin ? `${origin}/a/${artifactId}` : webUrl;
    return <ReaderNotice title="Access removed" detail="The owner stopped sharing this page with you, or deleted it." onOpenInBrowser={pageUrl ? () => void openInSystemBrowser(pageUrl) : undefined} onBack={onBack} />;
  }
  if (state.kind === "failed") return <ReaderNotice title="This page didn't open" detail={friendlyError(state.detail, "Bridge couldn't read it.")} onRetry={() => { setState({ kind: "loading" }); void load(false); }} onBack={onBack} />;
  if (state.kind === "loading") {
    return <div className="mx-auto w-full max-w-note px-4 pt-10 @min-[540px]/main:px-6 @min-[760px]/main:px-8">
      <SkeletonRegion label="Opening the shared page" className="space-y-4"><Skeleton className="h-7 w-64" /><SkeletonText lines={6} /></SkeletonRegion>
    </div>;
  }
  const { reading } = state;
  const artifact = reading.artifact;
  const browserUrl = webUrl ?? artifact.links.webUrl;
  // A public link reaches no room, so its blocks stay static here.
  // Asked before a shared write: whoever may make one, except the owner.
  const asks = artifact.viewerRole === "commenter" || artifact.viewerRole === "editor" || (artifact.viewerRole === "viewer" && artifact.allowViewerSharedStorage);
  // Until the reader's organizations are known, each block holds a
  // placeholder: never the static frame, which would load the block's markup.
  const blocks = isolated && !publicLink ? { pageId: artifact.pageId, asks, outside: orgs === null ? null : fromOutside(artifact, orgs) } : null;
  const parts = readingParts(reading.markdown, blocks !== null);
  return <div ref={sheet} className="relative">
    <NoteOutline area={sheet} />
    <article aria-label={reading.title || "Shared page"} className="mx-auto w-full max-w-note flex-1 px-4 pb-24 pt-6 @min-[540px]/main:px-6 @min-[760px]/main:px-12 @min-[760px]/main:pt-12">
      <header>
        <div className="flex flex-wrap items-center gap-1.5 text-meta text-muted-foreground">
          <Lock size={12} aria-hidden="true" />
          <span>Read only</span>
          <span aria-hidden="true">·</span>
          <span>{OWNER_LABEL[artifact.ownerKind]}</span>
          <RoleChip role={artifact.viewerRole} publicLink={publicLink} />
          {artifact.lastPublishedAt && <><span aria-hidden="true">·</span><span>Published {relativeTime(artifact.lastPublishedAt)}</span></>}
        </div>
        <h1 className="m-0 mt-2 font-reading text-note-title font-semibold text-foreground">{reading.title.trim() || "Untitled"}</h1>
        <div className="mt-3 flex flex-wrap items-center gap-1">
          <PrimaryButton busy={copying} onClick={() => void duplicate()}><Copy aria-hidden="true" />Duplicate to my space</PrimaryButton>
          <Pill onClick={() => void openInSystemBrowser(browserUrl)}><ExternalLink aria-hidden="true" />Open in browser</Pill>
        </div>
      </header>
      <div
        className="note-md mt-6"
        onClick={onOpenArtifact ? event => {
          if (event.defaultPrevented || event.button !== 0) return;
          const anchor = (event.target as HTMLElement | null)?.closest?.("a[href]");
          const href = anchor?.getAttribute("href");
          if (href && isAppArtifactLink(href)) {
            event.preventDefault();
            onOpenArtifact(href);
          }
        } : undefined}
      >
        <ReadingBody pieces={parts} reading={reading} blocks={blocks} onChanged={() => void load(true)} page={onlyHtmlBlock(parts) !== null} />
      </div>
    </article>
  </div>;
}

/** `outside` is null while the reader's organizations load. */
type ReadingBlocks = { pageId: string; asks: boolean; outside: boolean | null } | null;

function BlockWaiting() {
  return <div data-block-waiting="" className="my-3"><Skeleton className="h-24 w-full" /></div>;
}

let readerOrgs: Promise<Set<string>> | null = null;
let asking = false;

function askReaderOrgs(): Promise<Set<string>> {
  if (!readerOrgs) {
    asking = true;
    readerOrgs = bridgeApi.listCloudOwners().then(
      ({ owners }) => new Set(owners.flatMap(owner => (owner.orgId ? [owner.orgId] : []))),
      () => {
        readerOrgs = null;
        return new Set<string>();
      },
    ).finally(() => { asking = false; });
  }
  return readerOrgs;
}

/** The organizations the reader belongs to, from their cloud owners. Read
 *  once and shared, and read again on every account or sync change, so a
 *  sign-out, account switch, join or leave takes effect. Null until known.
 *  A failed read counts as none, so a page's blocks open paused rather than
 *  run unchecked. */
export function useReaderOrgs(): Set<string> | null {
  const [orgs, setOrgs] = useState<Set<string> | null>(null);
  useEffect(() => {
    let current = true;
    const take = (asked: Promise<Set<string>>) => void asked.then(next => { if (current) setOrgs(next); });
    take(askReaderOrgs());
    // A burst of changes shares the read already on its way.
    const again = () => {
      if (!asking) readerOrgs = null;
      take(askReaderOrgs());
    };
    const unlisten = [bridgeApi.onAccountChanged(again), bridgeApi.onSyncChanged(again)];
    return () => {
      current = false;
      for (const stop of unlisten) void stop.then(fn => fn(), () => undefined);
    };
  }, []);
  return orgs;
}

/** Whether an editable copy's blocks count as outside the reader's
 *  organization: null while the organizations load, and true when the
 *  copy's organization is unknown. */
export function copyOutside(copy: { shared: Pick<SharedPage, "role">; orgId?: string | null }, orgs: ReadonlySet<string> | null): boolean | null {
  if (orgs === null) return null;
  if (copy.orgId === undefined) return copy.shared.role !== "owner";
  return fromOutside({ orgId: copy.orgId, viewerRole: copy.shared.role }, orgs);
}

/** The copy a page says it is, from this Mac's own record: its role and
 *  whether it is in step are only known once Bridge Cloud has been asked. */
export function sharedCopyOf({ note, sharedCopy }: NotePage): { shared: SharedPage; title: string; orgId: string | null; unchecked: boolean } | null {
  if (!sharedCopy) return null;
  const { artifactId, orgId = null, pinned, revoked, lastSyncedAt } = sharedCopy;
  return {
    shared: { artifactId: artifactId ?? "", pageId: note.id, role: revoked ? "viewer" : "editor", mirrored: true, orgOwned: orgId !== null, pinned, state: revoked ? "revoked" : "live", lastSyncedAt },
    title: note.title ?? "", orgId, unchecked: true,
  };
}

/** Flags each HTML block of a page as content from outside the organization. */
export function flagOutsideBlocks(markdown: string) {
  const visit = (pieces: BundlePiece[]) => {
    for (const piece of pieces) {
      if (piece.kind === "html") blockGuard(guardKey("html", piece.html)).flagOutside();
      else if (piece.kind === "toggle") visit(piece.pieces);
    }
  };
  visit(readingParts(markdown, true));
}

/** For tests: ask for the reader's organizations again. */
export function forgetReaderOrgs() {
  readerOrgs = null;
  asking = false;
}

/** Whether a shared page comes from outside the reader's organization (A15):
 *  its HTML blocks then open paused until the reader runs them. */
export function fromOutside(artifact: Pick<Artifact, "orgId" | "viewerRole">, orgs: ReadonlySet<string>): boolean {
  if (artifact.viewerRole === "owner") return false;
  return !artifact.orgId || !orgs.has(artifact.orgId);
}

/** An HTML block of a shared page, its state in the page's room. Readers who
 *  may not write `shared` get the room's refusal, not a prompt. */
function ReadingHtml({ html, blockId, blocks, reading, page }: { html: string; blockId: string; blocks: NonNullable<ReadingBlocks>; reading: ArtifactReading; page: boolean }) {
  const dark = useDarkTheme();
  if (blocks.outside === null) return <BlockWaiting />;
  const images = async (path: string) => {
    const image = reading.images.find(candidate => candidate.shortHash === assetHash(path));
    if (!image) return null;
    const { mime, data } = await bridgeApi.readArtifactImage(reading.artifact.id, image.sha256);
    return `data:${mime};base64,${data}`;
  };
  const block = <InteractiveBlock html={html} blockId={blockId} images={images} frame="local" storage={bridgeStorage(blocks.pageId, blockId)} consent={blocks.asks ? sharedConsent(`bridge:${blocks.pageId}`, blockId) : null} theme={dark ? "dark" : "light"} fill={page} outside={blocks.outside} />;
  return <div className="font-sans"><PageMode on={page}>{block}</PageMode></div>;
}

/** Someone else's app block: the published copy, run only through this reader's own approved connection. */
function ReadingApp({ blockId, reading, blocks }: { blockId: string; reading: ArtifactReading; blocks: NonNullable<ReadingBlocks> }) {
  const dark = useDarkTheme();
  if (blocks.outside === null) return <BlockWaiting />;
  return <div className="font-sans">
    <ReaderAppBlock artifactId={reading.artifact.id} pageId={blocks.pageId} blockId={blockId} block={(reading.apps ?? []).find(app => app.blockId === blockId)} consent={blocks.asks ? sharedConsent(`bridge:${blocks.pageId}`, blockId) : null} theme={dark ? "dark" : "light"} outside={blocks.outside === true} />
  </div>;
}

function ReadingBody({ pieces, reading, blocks, onChanged, page = false }: { pieces: BundlePiece[]; reading: ArtifactReading; blocks: ReadingBlocks; onChanged: () => void; /** The pieces are one HTML block, which fills the reading area. */ page?: boolean }) {
  const keys = pieceKeys(pieces);
  return <>
    {pieces.map((piece, index) => {
      const key = keys[index];
      switch (piece.kind) {
        case "markdown":
          return <Markdown key={key} text={piece.text} />;
        case "image":
          return <SharedImage key={key} artifactId={reading.artifact.id} alt={piece.alt} sha256={reading.images.find(image => image.shortHash === piece.shortHash)?.sha256} />;
        case "drawing":
          return <SharedDrawing key={key} body={piece.body} />;
        case "theme":
          return <Suspense key={key} fallback={<SkeletonRegion label="Opening the theme"><Skeleton className="h-56 w-full" /></SkeletonRegion>}>
            <SharedTheme body={piece.body} artifactId={reading.artifact.id} images={reading.images} onChanged={onChanged} />
          </Suspense>;
        case "page":
          return <div key={key} className="font-sans">
            <Button variant="outline" className="max-w-full no-underline" render={<a href={`bridge://a/${piece.artifactId}`} data-note-link="" />}>
              <FileText aria-hidden="true" /><span className="min-w-0 truncate">{piece.title || "Untitled"}</span>
            </Button>
          </div>;
        case "toggle":
          return <details key={key} className="group/toggle">
            <summary className="flex cursor-default list-none items-center gap-1.5 font-semibold text-foreground marker:hidden">
              <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-muted-foreground transition-transform group-open/toggle:rotate-90" />
              {piece.summary || "Toggle"}
            </summary>
            <div className="note-md mt-3 pl-5">
              <ReadingBody pieces={piece.pieces} reading={reading} blocks={blocks} onChanged={onChanged} />
            </div>
          </details>;
        case "database":
          return <Markdown key={key} text={`**${piece.title || "Database"}**`} />;
        case "notice":
          return null;
        case "html":
          return blocks ? <ReadingHtml key={key} html={piece.html} blockId={piece.blockId} blocks={blocks} reading={reading} page={page} /> : null;
        case "app":
          return blocks ? <ReadingApp key={key} blockId={piece.blockId} reading={reading} blocks={blocks} /> : null;
      }
    })}
  </>;
}

export function SharedDrawing({ body }: { body: string }) {
  const scene = useMemo(() => parseScene(body), [body]);
  const dark = useDarkTheme();
  if (!scene) return <Markdown text={`\`\`\`\n${body}\n\`\`\``} />;
  return <figure data-drawing="" className="m-0 font-sans">
    <Suspense fallback={<SkeletonRegion label="Opening the drawing"><Skeleton className="h-40 w-full" /></SkeletonRegion>}>
      <DrawingPreview scene={scene} dark={dark} />
    </Suspense>
  </figure>;
}

function SharedImage({ artifactId, alt, sha256 }: { artifactId: string; alt: string; sha256?: string }) {
  const [source, setSource] = useState<string | null>(null);
  const [failed, setFailed] = useState(!sha256);
  useEffect(() => {
    if (!sha256) return;
    let live = true;
    bridgeApi.readArtifactImage(artifactId, sha256).then(
      image => { if (live) setSource(`data:${image.mime};base64,${image.data}`); },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, [artifactId, sha256]);
  if (failed) return <p className="m-0 font-sans text-meta text-muted-foreground">[Image unavailable{alt ? `: ${alt}` : ""}]</p>;
  if (!source) return <Skeleton className="h-32 w-full" />;
  return <img src={source} alt={alt} className="max-w-full rounded-card" />;
}

function ReaderNotice({ title, detail, onRetry, onOpenInBrowser, onBack }: { title: string; detail: string; onRetry?: () => void; onOpenInBrowser?: () => void; onBack: () => void }) {
  return <PaneState icon={Lock} role="alert" title={title} action={<>
    {onRetry && <Button onClick={onRetry}><RotateCw aria-hidden="true" />Try again</Button>}
    <Button variant="outline" onClick={onBack}>Back to Notes</Button>
    {onOpenInBrowser && <Button variant="ghost" onClick={onOpenInBrowser}><ExternalLink aria-hidden="true" />Open in browser</Button>}
  </>}>{detail}</PaneState>;
}

/**
 * Above a shared page's copy (A5b): whose page it is, my role, whether it is
 * offline, and **Pin offline** to keep it in step in the background.
 */
export function SharedCopyBar({ shared, ownerKind, pinning = false, notice, onPin }: {
  shared: SharedPage;
  ownerKind?: Artifact["ownerKind"];
  pinning?: boolean;
  notice?: string | null;
  onPin: (pinned: boolean) => void;
}) {
  return <div role="region" aria-label="Shared page" className="mx-auto flex w-full max-w-note flex-wrap items-center gap-1.5 px-4 pt-3 text-meta text-muted-foreground @min-[540px]/main:px-6 @min-[760px]/main:px-8">
    <Badge variant="muted" size="sm" className="shrink-0">Shared</Badge>
    <RoleChip role={shared.role} />
    {ownerKind && <span>{OWNER_LABEL[ownerKind]}</span>}
    {shared.state === "offline" && <span role="status" className="inline-flex items-center gap-1 text-foreground">
      <CloudOff size={12} aria-hidden="true" />Offline, last synced {sinceLabel(shared.lastSyncedAt)}
    </span>}
    <span className="flex-1" />
    <Pill aria-pressed={shared.pinned} disabled={pinning} onClick={() => onPin(!shared.pinned)}>
      {shared.pinned ? <><Pinned aria-hidden="true" />Pinned offline</> : <><Pin aria-hidden="true" />Pin offline</>}
    </Pill>
    {notice && <p role="alert" className="m-0 basis-full text-meta text-destructive">{notice}</p>}
  </div>;
}

/**
 * A shared page's copy whose owner ended my access (A5b): read only, with its
 * edits kept so they can be saved as a personal page, or removed.
 */
export function SharedCopyLocked({ page, ownerKind, busy, onCopy, onRemove, onBack }: {
  page: NotePage;
  ownerKind?: Artifact["ownerKind"];
  busy: "copy" | "remove" | null;
  onCopy: () => void;
  onRemove: () => void;
  onBack: () => void;
}) {
  const parts = useMemo(() => readingParts(page.markdown), [page.markdown]);
  // Images on a copy live on this Mac, under the names its Markdown uses.
  const paths = useMemo(() => {
    const found = new Map<string, string>();
    for (const match of page.markdown.matchAll(/assets\/([0-9a-f]{16})\.(png|jpg|gif|webp|svg)/g)) found.set(match[1] ?? "", match[0]);
    return found;
  }, [page.markdown]);
  return <article aria-label={page.note.title || "Shared page"} className="mx-auto w-full max-w-note flex-1 px-4 pb-24 pt-6 @min-[540px]/main:px-6 @min-[760px]/main:px-12 @min-[760px]/main:pt-12">
    <header>
      <div className="flex flex-wrap items-center gap-1.5 text-meta text-muted-foreground">
        <Lock size={12} aria-hidden="true" />
        <span>Read only</span>
        {ownerKind && <><span aria-hidden="true">·</span><span>{OWNER_LABEL[ownerKind]}</span></>}
      </div>
      <h1 className="m-0 mt-2 font-reading text-note-title font-semibold text-foreground">{page.note.title?.trim() || "Untitled"}</h1>
      <div role="alert" className="mt-4 rounded-app bg-foreground/6 px-4 py-3">
        <p className="m-0 text-ui font-medium text-foreground">Your access to this page ended.</p>
        <p className="m-0 mt-1 text-meta text-muted-foreground">Save a personal copy to keep it, edits made here included, or remove it from this Mac.</p>
        <div className="mt-3 flex flex-wrap items-center gap-1">
          <PrimaryButton busy={busy === "copy"} disabled={busy !== null} onClick={onCopy}><Copy aria-hidden="true" />Save a personal copy</PrimaryButton>
          <Pill disabled={busy !== null} onClick={onRemove}><Trash2 aria-hidden="true" />Remove from Shared</Pill>
          <Pill disabled={busy !== null} onClick={onBack}>Back to Notes</Pill>
        </div>
      </div>
    </header>
    <div className="note-md mt-6">
      {parts.map((piece, index) => {
        const key = `${piece.kind}-${index}`;
        if (piece.kind === "markdown") return <Markdown key={key} text={piece.text} />;
        if (piece.kind === "drawing") return <SharedDrawing key={key} body={piece.body} />;
        if (piece.kind === "theme") return <Markdown key={key} text={themeCode(piece.body)} />;
        if (piece.kind === "image") return <LocalImage key={key} path={paths.get(piece.shortHash)} alt={piece.alt} />;
        if (piece.kind === "toggle") return <Markdown key={key} text={`**${piece.summary || "Toggle"}**`} />;
        if (piece.kind === "database") return <Markdown key={key} text={`**${piece.title || "Database"}**`} />;
        return null;
      })}
    </div>
  </article>;
}

function LocalImage({ path, alt }: { path?: string; alt: string }) {
  const [source, setSource] = useState<string | null>(null);
  const [failed, setFailed] = useState(!path);
  useEffect(() => {
    if (!path) return;
    let live = true;
    bridgeApi.readNoteAsset(path).then(
      asset => { if (live) setSource(`data:${asset.mime};base64,${asset.data}`); },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, [path]);
  if (failed) return <p className="m-0 font-sans text-meta text-muted-foreground">[Image unavailable{alt ? `: ${alt}` : ""}]</p>;
  if (!source) return <Skeleton className="h-32 w-full" />;
  return <img src={source} alt={alt} className="max-w-full rounded-card" />;
}
