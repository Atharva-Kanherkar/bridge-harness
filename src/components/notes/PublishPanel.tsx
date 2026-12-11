// Publish a page to Bridge Cloud and manage its versions (docs/artifacts.md
// A2): a header pill that says whether the page is published, and a popover
// with Publish, the link, and the versions (name, restore, delete). Sharing
// it with people comes with A3; until then only the owner opens the link.

import { useCallback, useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { relativeTime } from "../../connectorSurface";
import type { Artifact, ArtifactVersion } from "../../types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MenuDivider, Pill, Popover, PrimaryButton } from "./NotesUi";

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

export function PublishPanel({ pageId, flush, onChanged }: {
  pageId: string;
  /** Store what was typed first, so the version holds it. False: not stored. */
  flush: () => Promise<boolean>;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [versions, setVersions] = useState<ArtifactVersion[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [naming, setNaming] = useState<{ hash: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const refresh = useCallback(async (withVersions: boolean) => {
    const found = await bridgeApi.pageArtifact(pageId);
    setArtifact(found);
    if (withVersions && found) setVersions((await bridgeApi.listArtifactVersions(found.id)).versions);
    if (!found) setVersions([]);
  }, [pageId]);

  useEffect(() => {
    let alive = true;
    void bridgeApi.pageArtifact(pageId).then(found => { if (alive) setArtifact(found); }).catch(() => {});
    let unlisten: (() => void) | undefined;
    void bridgeApi.onArtifactsChanged(payload => { if (payload.pageId === pageId) void refresh(open).catch(() => {}); })
      .then(stop => { if (alive) unlisten = stop; else stop(); });
    return () => { alive = false; unlisten?.(); };
  }, [pageId, refresh, open]);

  const act = async (label: string, work: () => Promise<void>, fallback: string) => {
    setBusy(label); setError(null); setNotice(null);
    try { await work(); } catch (cause) { setError(friendlyError(cause, fallback)); } finally { setBusy(null); }
  };
  const show = () => {
    setOpen(true); setError(null); setNotice(null);
    void act("load", () => refresh(true), "Couldn't read this page's versions.");
  };
  const close = () => { setOpen(false); setNaming(null); setDeleting(null); };

  const publish = () => act("publish", async () => {
    if (!(await flush())) return;
    const result = await bridgeApi.publishArtifact({ pageId, name: name.trim() || null });
    setName("");
    setArtifact(result.artifact);
    setNotice(result.outcome === "unchanged" ? "Nothing changed since the last version." : result.outcome === "skipped_stale" ? "A newer version was already published." : "Published.");
    setVersions((await bridgeApi.listArtifactVersions(result.artifact.id)).versions);
  }, "Couldn't publish this page.");

  const restore = (hash: string) => act(`restore:${hash}`, async () => {
    if (!artifact || !(await flush())) return;
    setArtifact(await bridgeApi.restoreArtifactVersion(artifact.id, hash));
    setVersions((await bridgeApi.listArtifactVersions(artifact.id)).versions);
    setNotice("Restored. The page and its link show that version.");
    onChanged();
  }, "Couldn't restore that version.");

  const saveName = () => naming && artifact && act(`name:${naming.hash}`, async () => {
    await bridgeApi.nameArtifactVersion(artifact.id, naming.hash, naming.name.trim() || null);
    setNaming(null);
    setVersions((await bridgeApi.listArtifactVersions(artifact.id)).versions);
  }, "Couldn't name that version.");

  const remove = (hash: string) => artifact && act(`delete:${hash}`, async () => {
    await bridgeApi.deleteArtifactVersion(artifact.id, hash);
    setDeleting(null);
    setVersions((await bridgeApi.listArtifactVersions(artifact.id)).versions);
  }, "Couldn't delete that version.");

  const unpublish = () => artifact && act("unpublish", async () => {
    setArtifact(await bridgeApi.unpublishArtifact(artifact.id));
    setNotice("The link no longer shows this page. Its versions stay here.");
  }, "Couldn't unpublish this page.");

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
            {live ? "Only you can open the link until you share it." : "A frozen copy goes to Bridge Cloud. Links to unpublished pages become plain text, and the project and chats stay on this Mac."}
          </p>
        </div>
        {live && artifact && <div className="flex items-center gap-2 rounded-md bg-muted px-2 py-1.5">
          <span className="min-w-0 flex-1 truncate text-meta text-muted-foreground">{artifact.links.webUrl}</span>
          <Button variant="quiet" size="xs" onClick={() => { void navigator.clipboard?.writeText(artifact.links.webUrl); setNotice("Link copied."); }}>Copy link</Button>
        </div>}
        <div className="flex items-center gap-2">
          <Input size="sm" aria-label="Version name" placeholder="Version name (optional)" value={name} maxLength={120} onChange={event => setName(event.target.value)} className="min-w-0 flex-1" />
          <PrimaryButton busy={busy === "publish"} disabled={!!busy} onClick={() => void publish()}>{live ? "Publish changes" : "Publish"}</PrimaryButton>
        </div>
        {error && <p role="alert" className="m-0 text-meta text-destructive">{error}</p>}
        {notice && !error && <p role="status" className="m-0 text-meta text-muted-foreground">{notice}</p>}
        {artifact && versions.length > 0 && <section aria-label="Versions">
          <p className="m-0 mb-1 text-caption font-medium text-faint">Versions</p>
          <ul className="m-0 flex max-h-64 list-none flex-col gap-0.5 overflow-y-auto p-0">
            {versions.map(version => <li key={version.hash} className="rounded-md px-1.5 py-1 hover:bg-muted">
              {naming?.hash === version.hash
                ? <form className="flex items-center gap-1.5" onSubmit={event => { event.preventDefault(); void saveName(); }}>
                  <Input size="sm" autoFocus aria-label="Name" value={naming.name} maxLength={120} onChange={event => setNaming({ hash: version.hash, name: event.target.value })} className="min-w-0 flex-1" />
                  <Button type="submit" variant="quiet" size="xs" loading={busy === `name:${version.hash}`}>Save</Button>
                  <Button type="button" variant="quiet" size="xs" onClick={() => setNaming(null)}>Cancel</Button>
                </form>
                : deleting === version.hash
                  ? <div role="alertdialog" aria-label="Delete version" className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 text-meta text-foreground">Delete this version for good?</span>
                    <Button variant="destructive" size="xs" loading={busy === `delete:${version.hash}`} onClick={() => void remove(version.hash)}>Delete</Button>
                    <Button variant="quiet" size="xs" onClick={() => setDeleting(null)}>Cancel</Button>
                  </div>
                  : <div className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate text-meta text-foreground">{versionLabel(version)}</span>
                    {version.isCurrent && <span className="shrink-0 text-caption text-muted-foreground">Current</span>}
                    <Button variant="quiet" size="xs" aria-label={`Name ${versionLabel(version)}`} onClick={() => setNaming({ hash: version.hash, name: version.name ?? "" })}>Name</Button>
                    {!version.isCurrent && <Button variant="quiet" size="xs" aria-label={`Restore ${versionLabel(version)}`} loading={busy === `restore:${version.hash}`} disabled={!!busy} onClick={() => void restore(version.hash)}>Restore</Button>}
                    {!version.isCurrent && !version.isPinned && <Button variant="quiet" size="xs" aria-label={`Delete ${versionLabel(version)}`} onClick={() => setDeleting(version.hash)}>Delete</Button>}
                  </div>}
            </li>)}
          </ul>
        </section>}
        {live && <>
          <MenuDivider />
          <Button variant="quiet" size="xs" className="self-start" loading={busy === "unpublish"} disabled={!!busy} onClick={() => void unpublish()}>Unpublish</Button>
        </>}
      </div>
    </Popover>
  </div>;
}
