// Share a published page (docs/artifacts.md A3): people by email, teams, the
// whole organization, and a public link, each inside what the organization's
// policy allows. Bridge Cloud enforces the policy; this dialog only says it in
// words. Every change here is the person's own click, so widening access never
// happens without them (D8).

import { useEffect, useRef, useState } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { Artifact, ArtifactGrant, ArtifactGrantRole, ShareArtifactParams } from "../../types";
import type { CloudOwner } from "../../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { Dialog, DialogPopup } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { PrimaryButton } from "./NotesUi";
import { firstLinkCard } from "../../linkCard";

export const ROLE_OPTIONS: { value: ArtifactGrantRole; label: string }[] = [
  { value: "viewer", label: "Can view" },
  { value: "commenter", label: "Can comment" },
  { value: "editor", label: "Can edit" },
];

const KIND_LABEL: Record<string, string> = { person: "Person", team: "Team", organization: "Organization" };

/** One line saying who can open the page, as the header shows it. */
export function audienceSentence(artifact: Artifact): string {
  switch (artifact.visibility) {
    case "public":
      return "Anyone with the public link can view.";
    case "organization":
      return "Everyone in the organization can open it.";
    case "shared":
      return "Only the people and teams below can open it.";
    default:
      return "Only you can open it.";
  }
}

/**
 * The one link to send. While the public link is on (and not paused) that is
 * the public link; otherwise the signed-in one. Both show the same published
 * version, so the person never has to choose between two links.
 */
export function shareLink(artifact: Artifact): { url: string; isPublic: boolean } {
  const publicUrl = artifact.links.publicUrl;
  return artifact.publicLinkRole && publicUrl && !artifact.publicLinkSuspended
    ? { url: publicUrl, isPublic: true }
    : { url: artifact.links.webUrl, isPublic: false };
}

const ATTRIBUTE: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** The iframe snippet for another site, or null while the public link is off or paused. */
export function embedCode(artifact: Artifact): string | null {
  const url = artifact.links.embedUrl;
  if (!url || !artifact.publicLinkRole || artifact.publicLinkSuspended) return null;
  const attr = (value: string) => value.replace(/[&<>"']/g, char => ATTRIBUTE[char] ?? char);
  return `<iframe src="${attr(url)}" title="${attr(artifact.title || "Bridge page")}" width="100%" height="600" style="border:0" referrerpolicy="no-referrer" loading="lazy"></iframe>`;
}

interface ShareDialogProps {
  artifact: Artifact;
  onClose: () => void;
  onChanged: (artifact: Artifact) => void;
  /** Asked once before the public link goes on, when there is something to be sure of. */
  publicQuestion?: string;
}

export function ShareDialog({ artifact: initial, onClose, onChanged, publicQuestion }: ShareDialogProps) {
  const [artifact, setArtifact] = useState(initial);
  const [owners, setOwners] = useState<CloudOwner[]>([]);
  const [email, setEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<ArtifactGrantRole>("viewer");
  const [team, setTeam] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Invite links exist only in the answer that made them (Bridge Cloud keeps
  // them hashed), so the dialog holds on to them while it is open.
  const [inviteLinks, setInviteLinks] = useState<Record<string, string>>({});
  // The role each access request would get; Approve grants it.
  const [approveRoles, setApproveRoles] = useState<Record<string, ArtifactGrantRole>>({});
  const [asking, setAsking] = useState(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    void bridgeApi.listCloudOwners().then(list => { if (aliveRef.current) setOwners(list.owners); }).catch(() => {});
    return () => { aliveRef.current = false; };
  }, []);

  const takenDown = !!artifact.takedown;
  const policy = artifact.sharingPolicy ?? null;
  // Why an audience is off: the organization's words, or null when allowed.
  const refused = (audience: "people" | "team" | "organization" | "public_link"): string | null => {
    if (!policy) return null;
    if (policy.artifacts === "off") return "Your organization has turned off sharing pages.";
    if (policy.audiences.includes(audience)) return null;
    return {
      people: "Your organization does not allow sharing with individual people.",
      team: "Your organization does not allow sharing with teams.",
      organization: "Your organization does not allow sharing with the whole organization.",
      public_link: "Your organization does not allow public links.",
    }[audience];
  };
  const blocked = takenDown || policy?.artifacts === "off";
  const inherited = artifact.ownerKind !== "person" && artifact.inheritedRole
    ? `Everyone in the ${artifact.ownerKind === "team" ? "team" : "organization"} that owns this page · ${artifact.ownerKind === "team" ? "can edit" : "can view"}`
    : null;
  const shared = artifact.grants.length > 0 || artifact.pendingInvites.length > 0 || !!artifact.publicLinkRole;
  const org = artifact.orgId ? owners.find(owner => owner.kind === "org" && owner.orgId === artifact.orgId) : undefined;
  // Teams this page may be shared with: the artifact's organization's, or the
  // caller's own teams for a personal page.
  const teams = owners.filter(owner => owner.kind === "team" && (artifact.orgId ? owner.orgId === artifact.orgId : true) && owner.id !== artifact.ownerId);
  const sharedTeams = new Set(artifact.grants.filter(grant => grant.principalKind === "team").map(grant => grant.principalId));
  const orgGrant = artifact.grants.find(grant => grant.principalKind === "organization");

  const run = async (label: string, work: () => Promise<Artifact>, fallback: string, done?: string) => {
    setBusy(label); setError(null); setNotice(null);
    try {
      const next = await work();
      // Before the link is on screen: chat apps keep the first preview they see.
      await firstLinkCard(next);
      if (!aliveRef.current) return;
      setArtifact(next);
      const made = next.pendingInvites.filter(open => open.inviteUrl);
      if (made.length > 0) setInviteLinks(links => ({ ...links, ...Object.fromEntries(made.map(open => [open.id, open.inviteUrl ?? ""])) }));
      onChanged(next);
      if (done) setNotice(done);
    } catch (cause) {
      if (aliveRef.current) setError(friendlyError(cause, fallback));
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };
  const share = (label: string, change: Omit<ShareArtifactParams, "artifactId">, fallback: string, done?: string) =>
    run(label, () => bridgeApi.shareArtifact({ artifactId: artifact.id, ...change }), fallback, done);

  const invite = () => {
    const address = email.trim();
    if (!address) return;
    void share("invite", { invites: [{ email: address, role: inviteRole }] }, "Couldn't share with that address.").then(() => {
      if (aliveRef.current) setEmail("");
    });
  };
  const setRole = (grant: ArtifactGrant, role: ArtifactGrantRole) =>
    void share(`role:${grant.principalId}`, { grants: [{ principalKind: grant.principalKind, principalId: grant.principalId, role }] }, "Couldn't change that role.");
  const remove = (grant: ArtifactGrant) =>
    void share(`remove:${grant.principalId}`, { removeGrants: [{ principalKind: grant.principalKind, principalId: grant.principalId }] }, "Couldn't remove that access.");

  const copy = (url: string, what: string) => {
    if (!navigator.clipboard?.writeText) { setError(`Couldn't copy ${what}.`); return; }
    void navigator.clipboard.writeText(url).then(
      () => { if (aliveRef.current) { setError(null); setNotice(`${what[0]?.toUpperCase()}${what.slice(1)} copied.`); } },
      () => { if (aliveRef.current) setError(`Couldn't copy ${what}.`); },
    );
  };

  const people = artifact.grants.filter(grant => grant.principalKind !== "organization");
  const link = shareLink(artifact);
  const embed = embedCode(artifact);

  // Removing access is always allowed, including during a takedown.
  // One change: every grant, invite and the public link go, or nothing does.
  const stopSharing = () => void share("stop", {
    removeGrants: artifact.grants.map(grant => ({ principalKind: grant.principalKind, principalId: grant.principalId })),
    revokeInvites: artifact.pendingInvites.map(open => open.id),
    ...(artifact.publicLinkRole ? { publicLink: "off" as const } : {}),
  }, "Couldn't stop sharing.", "Only you can open it now.");
  // A new invite link for the same address; the old one stops working.
  const setPublic = (on: boolean) => {
    setAsking(false);
    void share("link", { publicLink: on ? "viewer" : "off" }, "Couldn't change the public link.");
  };
  const newInviteLink = (email: string, role: ArtifactGrantRole) =>
    void share(`relink:${email}`, { invites: [{ email, role }] }, "Couldn't make a new invite link.", "New invite link made. The old one no longer works.");

  return <Dialog open onOpenChange={next => { if (!next && !busy) onClose(); }}>
    <DialogPopup aria-labelledby="share-title" className="max-h-[84dvh] max-w-md">
      <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-5">
        <header className="pr-8">
          <h2 id="share-title" className="m-0 text-ui font-semibold text-foreground">Share “{artifact.title || "Untitled"}”</h2>
          <p className="m-0 mt-1 text-meta text-muted-foreground">{audienceSentence(artifact)} {artifact.currentVersion ? "They see the published version, not your draft." : "Publish the page so they have something to open."}</p>
        </header>

        {takenDown ? <p role="alert" className="m-0 rounded-app bg-foreground/6 px-3 py-2 text-meta text-foreground">
          An organization admin took this page down{artifact.takedown?.reason ? `: ${artifact.takedown.reason}` : ""}. You can remove access, but not add it.
        </p> : policy?.artifacts === "off" && <p role="note" className="m-0 rounded-app bg-foreground/6 px-3 py-2 text-meta text-foreground">
          Your organization has turned off sharing pages. You can remove access, but not add it.
        </p>}

        <section aria-labelledby="share-people-title" className="flex flex-col gap-2">
          <h3 id="share-people-title" className="m-0 text-meta font-medium text-faint">Add people</h3>
          <form className="flex items-center gap-2" onSubmit={event => { event.preventDefault(); invite(); }}>
            <Input size="sm" type="email" aria-label="Email address" placeholder="name@example.com" value={email} disabled={blocked || !!refused("people")} onChange={event => setEmail(event.target.value)} className="min-w-0 flex-1" />
            <SelectField label="Role for the invite" size="sm" value={inviteRole} disabled={blocked || !!refused("people")} onChange={value => setInviteRole(value as ArtifactGrantRole)} options={ROLE_OPTIONS} className="w-32" />
            <PrimaryButton type="submit" busy={busy === "invite"} disabled={!!busy || blocked || !!refused("people") || !email.trim()}>Share</PrimaryButton>
          </form>
          <p className="m-0 text-meta text-muted-foreground">
            {refused("people") ?? (policy && !policy.peopleOutsideOrg
              ? "Only people in your organization can be added."
              : "A colleague gets access at once. Anyone else gets a link that works for this page only.")}
          </p>
        </section>

        {(teams.length > 0 || org) && <section aria-labelledby="share-groups-title" className="flex flex-col gap-2">
          <h3 id="share-groups-title" className="m-0 text-meta font-medium text-faint">Teams and organization</h3>
          {teams.length > 0 && <div className="flex items-center gap-2">
            <SelectField label="Team" size="sm" placeholder="Choose a team" value={team} disabled={blocked || !!refused("team")} onChange={setTeam} options={teams.filter(item => !sharedTeams.has(item.id)).map(item => ({ value: item.id, label: item.name }))} className="min-w-0 flex-1" />
            <Button variant="outline" loading={busy === "team"} disabled={!!busy || blocked || !!refused("team") || !team} onClick={() => void share("team", { grants: [{ principalKind: "team", principalId: team, role: "viewer" }] }, "Couldn't share with that team.").then(() => { if (aliveRef.current) setTeam(""); })}>Add team</Button>
          </div>}
          {teams.length > 0 && refused("team") && <p className="m-0 text-meta text-muted-foreground">{refused("team")}</p>}
          {org && artifact.orgId && <label className="flex items-center justify-between gap-3 text-ui text-foreground">
            <span>Everyone in {org.name} can view{!orgGrant && refused("organization") && <span className="block text-meta text-muted-foreground">{refused("organization")}</span>}</span>
            <Switch
              aria-label={`Everyone in ${org.name} can view`}
              checked={!!orgGrant}
              disabled={!!busy || (!orgGrant && (blocked || !!refused("organization")))}
              onCheckedChange={on => void share("org", on
                ? { grants: [{ principalKind: "organization", principalId: artifact.orgId ?? "", role: "viewer" }] }
                : { removeGrants: [{ principalKind: "organization", principalId: artifact.orgId ?? "" }] }, "Couldn't change organization access.")}
            />
          </label>}
        </section>}

        {(people.length > 0 || artifact.pendingInvites.length > 0 || inherited) && <section aria-labelledby="share-access-title" className="flex flex-col gap-1">
          <h3 id="share-access-title" className="m-0 mb-1 text-meta font-medium text-faint">People with access</h3>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {inherited && <li className="text-ui text-muted-foreground">{inherited}</li>}
            {people.map(grant => <li key={`${grant.principalKind}:${grant.principalId}`} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-ui text-foreground">
                {grant.displayName}<span className="ml-1.5 text-meta text-muted-foreground">{grant.suspended ? "Paused by your organization's policy" : KIND_LABEL[grant.principalKind]}</span>
                {grant.email && grant.email !== grant.displayName && <span className="block truncate text-meta text-muted-foreground">{grant.email}</span>}
              </span>
              <SelectField label={`Role for ${grant.displayName}`} size="sm" value={grant.role} disabled={!!busy} onChange={value => setRole(grant, value as ArtifactGrantRole)} options={ROLE_OPTIONS} className="w-32" />
              <Button variant="ghost" aria-label={`Remove ${grant.displayName}`} loading={busy === `remove:${grant.principalId}`} disabled={!!busy} onClick={() => remove(grant)}>Remove</Button>
            </li>)}
            {artifact.pendingInvites.map(invite => <li key={invite.id} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-ui text-foreground">{invite.email}<span className="ml-1.5 text-meta text-muted-foreground">Invited · {ROLE_OPTIONS.find(option => option.value === invite.role)?.label.toLowerCase()}</span></span>
              {inviteLinks[invite.id]
                ? <Button variant="ghost" aria-label={`Copy invite link for ${invite.email}`} onClick={() => copy(inviteLinks[invite.id] ?? "", "invite link")}>Copy link</Button>
                : <Button variant="ghost" aria-label={`New invite link for ${invite.email}`} loading={busy === `relink:${invite.email}`} disabled={!!busy || blocked} onClick={() => newInviteLink(invite.email, invite.role)}>New link</Button>}
              <Button variant="ghost" aria-label={`Revoke invite for ${invite.email}`} loading={busy === `revoke:${invite.id}`} disabled={!!busy} onClick={() => void run(`revoke:${invite.id}`, () => bridgeApi.revokeArtifactInvite(artifact.id, invite.id), "Couldn't revoke that invite.")}>Revoke</Button>
            </li>)}
          </ul>
        </section>}

        {(artifact.accessRequests ?? []).length > 0 && <section aria-labelledby="share-requests-title" className="flex flex-col gap-1">
          <h3 id="share-requests-title" className="m-0 mb-1 text-meta font-medium text-faint">Asking for access</h3>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {(artifact.accessRequests ?? []).map(request => <li key={request.id} className="flex items-start gap-2">
              <span className="min-w-0 flex-1 text-ui text-foreground">
                {request.displayName}<span className="ml-1.5 text-meta text-muted-foreground">asks to {ROLE_OPTIONS.find(option => option.value === request.role)?.label.toLowerCase().replace("can ", "")}</span>
                {request.email && request.email !== request.displayName && <span className="block truncate text-meta text-muted-foreground">{request.email}</span>}
                {request.note && <span className="block truncate text-meta text-muted-foreground">{request.note}</span>}
              </span>
              <SelectField label={`Role for ${request.displayName}`} size="sm" value={approveRoles[request.id] ?? "viewer"} disabled={!!busy || takenDown} onChange={value => setApproveRoles(roles => ({ ...roles, [request.id]: value as ArtifactGrantRole }))} options={ROLE_OPTIONS} className="w-32" />
              <Button variant="outline" aria-label={`Approve ${request.displayName}`} loading={busy === `approve:${request.id}`} disabled={!!busy || takenDown} onClick={() => void run(`approve:${request.id}`, () => bridgeApi.decideArtifactAccessRequest({ artifactId: artifact.id, requestId: request.id, decision: "approve", role: approveRoles[request.id] ?? "viewer" }), "Couldn't approve that request.")}>Approve</Button>
              <Button variant="ghost" aria-label={`Deny ${request.displayName}`} loading={busy === `deny:${request.id}`} disabled={!!busy} onClick={() => void run(`deny:${request.id}`, () => bridgeApi.decideArtifactAccessRequest({ artifactId: artifact.id, requestId: request.id, decision: "deny" }), "Couldn't deny that request.")}>Deny</Button>
            </li>)}
          </ul>
        </section>}

        <section aria-labelledby="share-link-title" className="flex flex-col gap-2 border-t border-foreground/8 pt-3">
          <h3 id="share-link-title" className="sr-only">Public link</h3>
          <label className="flex items-center justify-between gap-3 text-ui text-foreground">
            <span>Anyone with the link can view<span className="block text-meta text-muted-foreground">{artifact.publicLinkSuspended
              ? "Paused: your organization no longer allows public links, so the link opens nothing."
              : (!artifact.publicLinkRole && refused("public_link")) || "No sign-in. Search engines are asked not to list it."}</span></span>
            <Switch
              aria-label="Anyone with the link can view"
              checked={!!artifact.publicLinkRole}
              disabled={!!busy || (!artifact.publicLinkRole && (blocked || !!refused("public_link")))}
              onCheckedChange={on => { if (on && publicQuestion) setAsking(true); else setPublic(on); }}
            />
          </label>
          {asking && !artifact.publicLinkRole && <div role="alertdialog" aria-label={publicQuestion} className="flex flex-wrap items-center gap-2 rounded-app bg-foreground/6 px-3 py-2">
            <p className="m-0 min-w-0 flex-1 text-meta text-foreground">{publicQuestion}</p>
            <Button variant="ghost" onClick={() => setAsking(false)}>Cancel</Button>
            <Button autoFocus onClick={() => setPublic(true)}>Yes, turn it on</Button>
          </div>}
          <div className="flex items-center gap-2 rounded-app bg-foreground/6 px-2 py-1.5">
            <span className="min-w-0 flex-1 truncate text-meta text-muted-foreground">{link.url}</span>
            <Button variant="ghost" onClick={() => copy(link.url, "link")}>Copy link</Button>
            {link.isPublic && <Button variant="ghost" loading={busy === "reset"} disabled={!!busy || blocked || !!refused("public_link")} onClick={() => void run("reset", () => bridgeApi.resetArtifactLink(artifact.id), "Couldn't reset the link.", "New link made. The old one no longer works.")}>Reset</Button>}
          </div>
          {!link.isPublic && <p className="m-0 -mt-1 text-meta text-muted-foreground">Only people with access can open this link. They sign in first.</p>}
          {embed && <div className="flex items-center justify-between gap-3 text-ui text-foreground">
            <span>Embed on a website<span className="block text-meta text-muted-foreground">Stops working when you reset or turn off the link.</span></span>
            <Button variant="ghost" onClick={() => copy(embed, "embed code")}>Copy embed code</Button>
          </div>}
          <label className="flex items-center justify-between gap-3 text-ui text-foreground">
            <span>Always share the latest version<span className="block text-meta text-muted-foreground">Off, people see the version you choose in Publish.</span></span>
            <Switch
              aria-label="Always share the latest version"
              checked={artifact.shareLatest}
              disabled={!!busy}
              onCheckedChange={on => void share("latest", { shareLatest: on }, "Couldn't change which version is shared.")}
            />
          </label>
          <label className="flex items-center justify-between gap-3 text-ui text-foreground">
            <span>Viewers can see earlier versions</span>
            <Switch
              aria-label="Viewers can see earlier versions"
              checked={artifact.allowViewerHistory}
              disabled={!!busy || (blocked && !artifact.allowViewerHistory)}
              onCheckedChange={on => void share("history", { allowViewerHistory: on }, "Couldn't change version history.")}
            />
          </label>
        </section>

        {shared && <Button variant="ghost" className="self-start" loading={busy === "stop"} disabled={!!busy} onClick={stopSharing}>Stop sharing</Button>}
        {error && <p role="alert" className="m-0 text-meta text-destructive">{error}</p>}
        {notice && !error && <p role="status" className="m-0 text-meta text-muted-foreground">{notice}</p>}
      </div>
    </DialogPopup>
  </Dialog>;
}
