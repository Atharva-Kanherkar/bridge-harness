// Shared pages in Notes (docs/artifacts.md A5): the sidebar's Shared section,
// the role chip, and the read-only reader for a page this Mac does not have.
// Everything here comes from Bridge Cloud on demand; nothing is stored, and a
// page someone else shared is never joined as a room here.
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { ChevronRight, Copy, ExternalLink, Lock, RotateCw } from "lucide-react";
import { clsx } from "clsx";
import { bridgeApi } from "../../api";
import { errorMessage, friendlyError } from "../../errors";
import { relativeTime } from "../../connectorSurface";
import { openInSystemBrowser } from "../../externalLinks";
import { useLatest } from "../../useLatest";
import type { Artifact, ArtifactReading } from "../../types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton, SkeletonRegion, SkeletonText } from "@/components/ui/skeleton";
import { Markdown } from "../Markdown";
import { Pill, PrimaryButton } from "./NotesUi";

/** How often the Shared list re-reads while Notes is open. */
export const SHARED_REFRESH_MS = 60_000;
/** A window focus re-reads it only when the last read is at least this old. */
export const SHARED_FOCUS_MIN_MS = 30_000;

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
export function SharedSection({ activeArtifactId, onOpen, onMine, refreshMs = SHARED_REFRESH_MS, focusMinMs = SHARED_FOCUS_MIN_MS }: {
  activeArtifactId: string | null;
  onOpen: (artifact: Artifact) => void;
  onMine: (pageIds: ReadonlySet<string>) => void;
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

  const refresh = useCallback(async () => {
    const mine = ++ticket.current;
    lastRead.current = Date.now();
    try {
      const [shared, published] = await Promise.all([bridgeApi.listArtifacts("shared_with_me"), bridgeApi.listArtifacts("mine")]);
      if (mine !== ticket.current) return;
      setLists({ shared_with_me: shared.artifacts, mine: published.artifacts });
      setFailure(null);
      onMineRef.current(new Set(published.artifacts.map(artifact => artifact.pageId)));
    } catch (error) {
      if (mine === ticket.current) setFailure(errorMessage(error));
    } finally {
      if (mine === ticket.current) setLoading(false);
    }
  }, [onMineRef]);

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- refresh sets the lists only from Bridge Cloud's answer
    void refresh();
    const every = setInterval(() => void refresh(), refreshMs);
    const onFocus = () => { if (Date.now() - lastRead.current >= focusMinMs) void refresh(); };
    window.addEventListener("focus", onFocus);
    const unlisten = bridgeApi.onArtifactsChanged(() => void refresh());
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

  return <section aria-label="Shared pages" className="shrink-0 border-t border-border px-2 pt-1.5">
    <div className="flex items-center gap-1 pl-1">
      <Button variant="text" size="xs" aria-expanded={open} onClick={toggle} className="flex-1 justify-start">
        <ChevronRight aria-hidden="true" className={clsx("transition-transform", open && "rotate-90")} />Shared
      </Button>
      {open && <Button variant="quiet" size="icon-2xs" aria-label="Refresh shared pages" tooltip="Refresh" loading={loading} onClick={() => { setLoading(true); void refresh(); }}><RotateCw aria-hidden="true" /></Button>}
    </div>
    {open && <div className="pb-2">
      <Segmented
        label="Shared pages"
        value={tab}
        onChange={setTab}
        options={[{ value: "shared_with_me", label: "Shared with me" }, { value: "mine", label: "Published by me" }]}
        className="mx-1 mt-1 flex *:flex-1"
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
      {meta.length > 0 && <span className="mt-0.5 block truncate text-caption text-faint">{meta.join(" · ")}</span>}
    </span>
  </RowButton>;
}

// ---------------------------------------------------------------- reader

const IMAGE_LINE = /^!\[([^\]]*)\]\(assets\/([0-9a-f]{16})\.(?:png|jpg|gif|webp|svg)\)\s*$/;

/** The reading split into runs of Markdown and the image lines between them. */
export function readingParts(markdown: string): ({ kind: "text"; text: string } | { kind: "image"; alt: string; shortHash: string })[] {
  const parts: ({ kind: "text"; text: string } | { kind: "image"; alt: string; shortHash: string })[] = [];
  let run: string[] = [];
  const flush = () => { if (run.join("").trim()) parts.push({ kind: "text", text: run.join("\n") }); run = []; };
  for (const line of markdown.split("\n")) {
    const image = IMAGE_LINE.exec(line.trim());
    if (!image) { run.push(line); continue; }
    flush();
    parts.push({ kind: "image", alt: image[1], shortHash: image[2] });
  }
  flush();
  return parts;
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
export function SharedReader({ artifactId, publicLink = false, webUrl, onDuplicated, onBack, onError }: {
  artifactId: string;
  /** Opened through a public link rather than a grant. */
  publicLink?: boolean;
  /** The link it was opened from, when that was a web link. */
  webUrl?: string;
  onDuplicated: (pageId: string) => void;
  onBack: () => void;
  onError: (message: string) => void;
}) {
  const [state, setState] = useState<ReaderState>({ kind: "loading" });
  const [copying, setCopying] = useState(false);
  const ticket = useRef(0);

  const load = useCallback(async () => {
    const mine = ++ticket.current;
    try {
      const reading = await bridgeApi.readArtifact(artifactId);
      if (mine === ticket.current) setState({ kind: "ready", reading });
    } catch (error) {
      if (mine !== ticket.current) return;
      const detail = errorMessage(error);
      setState(isAccessRemoved(detail) ? { kind: "removed" } : { kind: "failed", detail });
    }
  }, [artifactId]);

  // A new page remounts the reader (its key), so it starts out loading.
  // oxlint-disable-next-line react/set-state-in-effect -- load sets the reading only from Bridge Cloud's answer
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const unlisten = bridgeApi.onArtifactsChanged(payload => {
      if (payload.artifactId !== artifactId) return;
      if (payload.reason === "access_revoked" || payload.reason === "deleted" || payload.reason === "takedown") {
        ticket.current += 1;
        setState({ kind: "removed" });
        return;
      }
      void load();
    });
    return () => { void unlisten.then(stop => stop()); };
  }, [artifactId, load]);

  const duplicate = async () => {
    setCopying(true);
    try {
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

  if (state.kind === "removed") return <ReaderNotice title="Access removed" detail="The owner stopped sharing this page with you, or deleted it." onBack={onBack} />;
  if (state.kind === "failed") return <ReaderNotice title="This page didn't open" detail={friendlyError(state.detail, "Bridge couldn't read it.")} onRetry={() => { setState({ kind: "loading" }); void load(); }} onBack={onBack} />;
  if (state.kind === "loading") {
    return <div className="mx-auto w-full max-w-[44rem] px-4 pt-10 @min-[540px]/main:px-6 @min-[760px]/main:px-8">
      <SkeletonRegion label="Opening the shared page" className="space-y-4"><Skeleton className="h-7 w-64" /><SkeletonText lines={6} /></SkeletonRegion>
    </div>;
  }
  const { reading } = state;
  const artifact = reading.artifact;
  const browserUrl = webUrl ?? artifact.links.webUrl;
  return <article aria-label={reading.title || "Shared page"} className="mx-auto w-full max-w-[44rem] flex-1 px-4 pb-24 pt-6 @min-[540px]/main:px-6 @min-[760px]/main:px-8 @min-[760px]/main:pt-10">
    <header>
      <div className="flex flex-wrap items-center gap-1.5 text-meta text-muted-foreground">
        <Lock size={12} aria-hidden="true" />
        <span>Read only</span>
        <span aria-hidden="true">·</span>
        <span>{OWNER_LABEL[artifact.ownerKind]}</span>
        <RoleChip role={artifact.viewerRole} publicLink={publicLink} />
        {artifact.lastPublishedAt && <><span aria-hidden="true">·</span><span>Published {relativeTime(artifact.lastPublishedAt)}</span></>}
      </div>
      <h1 className="m-0 mt-2 text-2xl font-semibold tracking-tight text-foreground">{reading.title.trim() || "Untitled"}</h1>
      <div className="mt-3 flex flex-wrap items-center gap-1">
        <PrimaryButton busy={copying} onClick={() => void duplicate()}><Copy aria-hidden="true" />Duplicate to my space</PrimaryButton>
        <Pill onClick={() => void openInSystemBrowser(browserUrl)}><ExternalLink aria-hidden="true" />Open in browser</Pill>
      </div>
    </header>
    <div className="note-md mt-6">
      {readingParts(reading.markdown).map((part, index) => part.kind === "text"
        ? <Markdown key={index} text={part.text} />
        : <SharedImage key={index} artifactId={artifact.id} alt={part.alt} sha256={reading.images.find(image => image.shortHash === part.shortHash)?.sha256} />)}
    </div>
  </article>;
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
  if (failed) return <p className="my-3 text-meta text-muted-foreground">[Image unavailable{alt ? `: ${alt}` : ""}]</p>;
  if (!source) return <Skeleton className="my-3 h-32 w-full" />;
  return <img src={source} alt={alt} className="my-3 max-w-full rounded-card" />;
}

function ReaderNotice({ title, detail, onRetry, onBack }: { title: string; detail: string; onRetry?: () => void; onBack: () => void }) {
  return <div role="alert" className="grid flex-1 place-items-center px-4 pb-24 pt-16">
    <div className="max-w-sm text-center">
      <span aria-hidden="true" className="mx-auto grid size-10 place-items-center rounded-tile bg-muted text-muted-foreground"><Lock size={18} strokeWidth={1.75} /></span>
      <h2 className="m-0 mt-4 text-heading font-semibold text-foreground">{title}</h2>
      <p className="m-0 mt-1.5 break-words text-ui leading-relaxed text-muted-foreground">{detail}</p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-1">
        {onRetry && <PrimaryButton onClick={onRetry}>Try again</PrimaryButton>}
        {onRetry ? <Pill onClick={onBack}>Back to Notes</Pill> : <PrimaryButton onClick={onBack}>Back to Notes</PrimaryButton>}
      </div>
    </div>
  </div>;
}
