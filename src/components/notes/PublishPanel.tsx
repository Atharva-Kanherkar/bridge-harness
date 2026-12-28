// Publish a page to Bridge Cloud and manage its versions (docs/artifacts.md
// A2): a header pill that says whether the page is published, and a popover
// with Publish, the link, and the versions (name, restore, delete). Share
// opens the share dialog (A3).

import { useCallback, useEffect, useRef, useState } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { relativeTime } from "../../connectorSurface";
import type { Artifact, ArtifactVersion } from "../../types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MenuDivider, Pill, Popover, PrimaryButton } from "./NotesUi";
import { audienceSentence, ShareDialog, shareLink } from "./ShareDialog";
import { versionLabel as authorLabel } from "../../notesHistory";
import { firstLinkCard, refreshLinkCard } from "../../linkCard";

/** "Published just now", "Published 5m ago", "Published Oct 3". */
export function publishedLabel(iso: string | null | undefined, now?: Date): string {
  if (!iso) return "Not published";
  const age = relativeTime(iso, now);
  if (!age || age === "now") return "Published just now";
  return /^\d+[mhd]$/.test(age) ? `Published ${age} ago` : `Published ${age}`;
}

function versionLabel(version: ArtifactVersion): string {
  if (version.name) return version.name;
  const when = new Date(version.createdAt);
  return Number.isNaN(when.getTime()) ? version.hash.slice(0, 8) : when.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

interface PublishPanelProps {
  pageId: string;
  /** Store what was typed first, so the version holds it. False: not stored. */
  flush: () => Promise<boolean>;
  onChanged: () => void;
  /** Asked before the public link goes on. */
  publicQuestion?: string;
}

export function PublishPanel(props: PublishPanelProps) {
  return <PublishPanelInner key={props.pageId} {...props} />;
}

function PublishPanelInner({ pageId, flush, onChanged, publicQuestion }: PublishPanelProps) {
  const [open, setOpen] = useState(false);
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [versions, setVersions] = useState<ArtifactVersion[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [naming, setNaming] = useState<{ hash: string; name: string } | null>(null);
  // Tells an agent's publish for me from one for a teammate (A6).
  const [me, setMe] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    bridgeApi.accountStatus().then(status => { if (live) setMe(status.user?.id ?? null); }, () => {});
    return () => { live = false; };
  }, [open]);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const aliveRef = useRef(true);
  const openRef = useRef(false);

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  const refresh = useCallback(async (withVersions: boolean) => {
    const found = await bridgeApi.pageArtifact(pageId);
    if (!aliveRef.current) return;
    setArtifact(found);
    // Another publish (auto, an editor, an agent) may have changed the title
    // or summary the link card shows; the card dedupes by both.
    if (found) void refreshLinkCard(found);
    if (withVersions && found) {
      const listed = await bridgeApi.listArtifactVersions(found.id);
      if (!aliveRef.current) return;
      setVersions(listed.versions);
    } else if (!found) {
      setVersions([]);
    }
  }, [pageId]);

  useEffect(() => {
    aliveRef.current = true;
    void bridgeApi.pageArtifact(pageId).then(found => { if (aliveRef.current) setArtifact(found); }).catch(() => {});
    let unlisten: (() => void) | undefined;
    void bridgeApi.onArtifactsChanged(payload => { if (payload.pageId === pageId) void refresh(openRef.current).catch(() => {}); })
      .then(stop => { if (aliveRef.current) unlisten = stop; else stop(); });
    return () => { aliveRef.current = false; unlisten?.(); };
  }, [pageId, refresh]);

  const act = async (label: string, work: (isCurrent: () => boolean) => Promise<void>, fallback: string) => {
    const isCurrent = () => aliveRef.current;
    setBusy(label); setError(null); setNotice(null);
    try {
      await work(isCurrent);
    } catch (cause) {
      if (isCurrent()) setError(friendlyError(cause, fallback));
    } finally {
      if (isCurrent()) setBusy(null);
    }
  };
  const show = () => {
    setOpen(true); setError(null); setNotice(null);
    void act("load", () => refresh(true), "Couldn't read this page's versions.");
  };
  const close = () => { setOpen(false); setNaming(null); setDeleting(null); };

  const publish = () => act("publish", async (isCurrent) => {
    if (!(await flush()) || !isCurrent()) return;
    const result = await bridgeApi.publishArtifact({ pageId, name: name.trim() || null });
    if (!isCurrent()) return;
    setName("");
    setArtifact(result.artifact);
    // Even "unchanged": a background publish may have moved the title first.
    // Waited for: a new title drops the old card, and chat apps keep the first preview they see.
    await firstLinkCard(result.artifact);
    if (!isCurrent()) return;
    setNotice(result.outcome === "unchanged" ? "Nothing changed since the last version." : result.outcome === "skipped_stale" ? "A newer version was already published." : "Published.");
    const listed = await bridgeApi.listArtifactVersions(result.artifact.id);
    if (isCurrent()) setVersions(listed.versions);
  }, "Couldn't publish this page.");

  const restore = (hash: string) => act(`restore:${hash}`, async (isCurrent) => {
    if (!artifact || !(await flush()) || !isCurrent()) return;
    const restored = await bridgeApi.restoreArtifactVersion(artifact.id, hash);
    if (!isCurrent()) return;
    setArtifact(restored);
    void refreshLinkCard(restored);
    const listed = await bridgeApi.listArtifactVersions(artifact.id);
    if (!isCurrent()) return;
    setVersions(listed.versions);
    setNotice("Restored. The page and its link show that version.");
    onChanged();
  }, "Couldn't restore that version.");

  const saveName = () => naming && artifact && act(`name:${naming.hash}`, async (isCurrent) => {
    await bridgeApi.nameArtifactVersion(artifact.id, naming.hash, naming.name.trim() || null);
    if (!isCurrent()) return;
    setNaming(null);
    const listed = await bridgeApi.listArtifactVersions(artifact.id);
    if (isCurrent()) setVersions(listed.versions);
  }, "Couldn't name that version.");

  const remove = (hash: string) => artifact && act(`delete:${hash}`, async (isCurrent) => {
    await bridgeApi.deleteArtifactVersion(artifact.id, hash);
    if (!isCurrent()) return;
    setDeleting(null);
    const listed = await bridgeApi.listArtifactVersions(artifact.id);
    if (isCurrent()) setVersions(listed.versions);
  }, "Couldn't delete that version.");

  const unpublish = () => artifact && act("unpublish", async (isCurrent) => {
    const updated = await bridgeApi.unpublishArtifact(artifact.id);
    if (!isCurrent()) return;
    setArtifact(updated);
    setVersions(previous => previous.map(version => ({ ...version, isCurrent: false, isPinned: false })));
    setNotice("The link no longer shows this page. Its versions stay here.");
  }, "Couldn't unpublish this page.");

  const copyLink = (url: string) => {
    if (!navigator.clipboard?.writeText) {
      setError("Couldn't copy link.");
      return;
    }
    void navigator.clipboard.writeText(url).then(
      () => { if (aliveRef.current) { setError(null); setNotice("Link copied."); } },
      () => { if (aliveRef.current) setError("Couldn't copy link."); },
    );
  };

  const live = !!artifact?.currentVersion;
  return <div className="relative">
    <Pill aria-expanded={open} aria-haspopup="dialog" active={open} onClick={() => open ? close() : show()}>
      {live && <span className="size-1.5 rounded-full bg-foreground" aria-hidden="true" />}
      {live ? "Published" : "Publish"}
    </Pill>
    <Popover open={open} onClose={close} label="Publish" align="end" width="w-80">
      <div className="flex flex-col gap-3 p-2">
        <div>
          <p className="m-0 text-ui font-medium text-foreground">{live ? publishedLabel(artifact?.lastPublishedAt) : "Publish this page"}</p>
          <p className="m-0 mt-0.5 text-meta text-muted-foreground">
            {live && artifact ? audienceSentence(artifact) : "A frozen copy goes to Bridge Cloud. Links to unpublished pages become plain text, and the project and chats stay on this Mac."}
          </p>
        </div>
        {live && artifact && <div className="flex items-center gap-2 rounded-app bg-foreground/6 px-2 py-1.5">
          <span className="min-w-0 flex-1 truncate text-meta text-muted-foreground">{shareLink(artifact).url}</span>
          <Button variant="ghost" disabled={busy === "publish"} onClick={() => copyLink(shareLink(artifact).url)}>Copy link</Button>
          {artifact.viewerRole === "owner" && <Button variant="ghost" onClick={() => { close(); setSharing(true); }}>Share</Button>}
        </div>}
        <div className="flex items-center gap-2">
          <Input size="sm" aria-label="Version name" placeholder="Version name (optional)" value={name} maxLength={120} onChange={event => setName(event.target.value)} className="min-w-0 flex-1" />
          <PrimaryButton busy={busy === "publish"} disabled={!!busy} onClick={() => void publish()}>{live ? "Publish changes" : "Publish"}</PrimaryButton>
        </div>
        {error && <p role="alert" className="m-0 text-meta text-destructive">{error}</p>}
        {notice && !error && <p role="status" className="m-0 text-meta text-muted-foreground">{notice}</p>}
        {artifact && versions.length > 0 && <section aria-label="Versions">
          <p className="m-0 mb-1 text-meta font-medium text-faint">Versions</p>
          <ul className="m-0 flex max-h-64 list-none flex-col gap-0.5 overflow-y-auto p-0">
            {versions.map(version => <li key={version.hash} className="rounded-md px-1.5 py-1 hover:bg-muted">
              {naming?.hash === version.hash
                ? <form className="flex items-center gap-1.5" onSubmit={event => { event.preventDefault(); void saveName(); }}>
                  <Input size="sm" autoFocus aria-label="Name" value={naming.name} maxLength={120} onChange={event => setNaming({ hash: version.hash, name: event.target.value })} className="min-w-0 flex-1" />
                  <Button type="submit" variant="ghost" loading={busy === `name:${version.hash}`} disabled={!!busy}>Save</Button>
                  <Button type="button" variant="ghost" disabled={!!busy} onClick={() => setNaming(null)}>Cancel</Button>
                </form>
                : deleting === version.hash
                  ? <div role="alertdialog" aria-label="Delete version" className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 text-meta text-foreground">Delete this version for good?</span>
                    <Button variant="destructive" loading={busy === `delete:${version.hash}`} disabled={!!busy} onClick={() => void remove(version.hash)}>Delete</Button>
                    <Button variant="ghost" disabled={!!busy} onClick={() => setDeleting(null)}>Cancel</Button>
                  </div>
                  : <div className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate text-meta text-foreground">
                      {versionLabel(version)}
                      {version.actor.startsWith("agent:") && <span className="ml-1.5 text-meta text-muted-foreground">{authorLabel(version.actor, () => undefined, version.authorPersonId, me)}</span>}
                    </span>
                    {version.isCurrent && <span className="shrink-0 text-meta text-muted-foreground">Current</span>}
                    <Button variant="ghost" aria-label={`Name ${versionLabel(version)}`} disabled={!!busy} onClick={() => setNaming({ hash: version.hash, name: version.name ?? "" })}>Name</Button>
                    {!version.isCurrent && <Button variant="ghost" aria-label={`Restore ${versionLabel(version)}`} loading={busy === `restore:${version.hash}`} disabled={!!busy} onClick={() => void restore(version.hash)}>Restore</Button>}
                    {!version.isCurrent && !version.isPinned && <Button variant="ghost" aria-label={`Delete ${versionLabel(version)}`} disabled={!!busy} onClick={() => setDeleting(version.hash)}>Delete</Button>}
                  </div>}
            </li>)}
          </ul>
        </section>}
        {live && <>
          <MenuDivider />
          <Button variant="ghost" className="self-start" loading={busy === "unpublish"} disabled={!!busy} onClick={() => void unpublish()}>Unpublish</Button>
        </>}
      </div>
    </Popover>
    {sharing && artifact && <ShareDialog artifact={artifact} onClose={() => setSharing(false)} onChanged={setArtifact} publicQuestion={publicQuestion} />}
  </div>;
}
