// A Factory task's proof: the nine-dimension risk matrix of the commit it
// proves, the attestation badge, and the evidence the verifier kept (gate
// logs, reports, screenshots, recordings) with a viewer. Laid out like a
// pull request's checks list beside a file viewer. A stale attestation (the
// pull request moved past the signed commit) is a blocking banner on top.
import { useEffect, useState } from "react";
import { Archive, ExternalLink, FileText, Film, Image as ImageIcon, RefreshCw, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { RowButton } from "@/components/ui/row";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { openExternalUrl } from "../../externalLinks";
import { EVIDENCE_REMOTE_LABEL, artifactView, formatSize, proofBadge, redactionText, shortSha, type ArtifactView } from "../../factoryCockpit";
import type { EvidenceGetResult, FactoryEvidence, ProofGetResult } from "../../protocol/generated/protocol";
import { BADGE_ICON, VerificationRows } from "./VerificationPanel";

export type ProofApi = Pick<typeof bridgeApi, "factoryProof" | "factoryEvidence" | "factoryEvidenceLink">;

const VIEW_ICON: Record<ArtifactView, typeof FileText> = { image: ImageIcon, video: Film, text: FileText, archive: Archive };

function keptUntil(expiresAt: string): string {
  return new Date(expiresAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function ProofAttestationPage({ taskId, api }: { taskId: string; api: ProofApi }) {
  const [proof, setProof] = useState<ProofGetResult>();
  const [error, setError] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const [reloads, setReloads] = useState(0);

  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const next = await api.factoryProof(taskId);
        if (!live) return;
        setProof(next);
        setError(undefined);
        setSelected(current => current && next.artifacts.some(artifact => artifact.id === current) ? current : next.artifacts[0]?.id);
      } catch (failure) {
        if (live) setError(friendlyError(failure, "Couldn't read this task's proof."));
      }
    };
    void load();
    return () => { live = false; };
  }, [api, taskId, reloads]);

  const badge = proofBadge(proof);
  const BadgeIcon = BADGE_ICON[badge.tone];
  const artifact = proof?.artifacts.find(item => item.id === selected);
  const head = proof?.prHeadSha ?? proof?.task.headSha ?? undefined;

  return <section aria-label="Proof" className="flex min-h-0 flex-col gap-3 p-4">
    <header className="flex flex-wrap items-center gap-2">
      <h2 className="truncate text-ui font-medium">{proof?.task.title ?? "Proof"}</h2>
      <Badge variant={badge.tone} aria-label={`Attestation: ${badge.label}`}><BadgeIcon className="size-3" aria-hidden />{badge.label}</Badge>
      {proof?.commitSha && <span className="font-mono text-caption text-muted-foreground">{shortSha(proof.commitSha)}</span>}
      {proof?.attestation && <span className="text-caption text-muted-foreground">key {proof.attestation.keyId.slice(0, 12)}</span>}
      <Button className="ml-auto" size="xs" variant="ghost" onClick={() => setReloads(count => count + 1)}><RefreshCw aria-hidden />Refresh</Button>
    </header>
    {proof?.stale && proof.attestation && <Alert variant="warning" aria-label="Stale attestation">
      <TriangleAlert aria-hidden />
      <AlertTitle>Don't merge yet.</AlertTitle>
      <AlertDescription>
        The attestation signs {shortSha(proof.attestation.commitSha)}, but the pull request is on {head ? shortSha(head) : "a newer commit"}. Bridge verifies the new head before it can be merged.
      </AlertDescription>
    </Alert>}
    {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
    {proof && <div className="grid min-h-0 gap-3 md:grid-cols-[minmax(16rem,22rem)_minmax(0,1fr)]">
      <Card aria-label="Risk matrix" className="flex min-h-0 flex-col">
        <h3 className="px-3 pt-2 pb-1 text-caption font-medium text-muted-foreground">Risk matrix</h3>
        <div className="pb-2"><VerificationRows checks={proof.checks} /></div>
      </Card>
      <Card aria-label="Evidence" className="flex min-h-0 flex-col">
        <h3 className="px-3 pt-2 pb-1 text-caption font-medium text-muted-foreground">Evidence</h3>
        {proof.artifacts.length === 0
          ? <p className="px-3 pb-3 text-caption text-muted-foreground">The verifier kept no artifacts for this commit.</p>
          : <ul aria-label="Artifacts" className="flex flex-col px-1">
            {proof.artifacts.map(item => <ArtifactRow key={item.id} artifact={item} active={item.id === selected} onSelect={() => setSelected(item.id)} />)}
          </ul>}
        {artifact && <Viewer key={artifact.id} artifact={artifact} api={api} />}
      </Card>
    </div>}
  </section>;
}

function ArtifactRow({ artifact, active, onSelect }: { artifact: FactoryEvidence; active: boolean; onSelect: () => void }) {
  const Icon = VIEW_ICON[artifactView(artifact.contentType)];
  const redacted = redactionText(artifact.redactions);
  return <li>
    <RowButton size="sm" tone="muted" aria-pressed={active} aria-label={`${artifact.name}, ${artifact.kind}`} onClick={onSelect}>
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="truncate text-foreground">{artifact.name}</span>
      <span className="shrink-0 text-muted-foreground">{formatSize(artifact.size)}</span>
      {redacted && <span className="shrink-0 text-warning">{redacted}</span>}
      <span className={cn("ml-auto shrink-0", artifact.remote === "failed" ? "text-destructive" : "text-muted-foreground")}>{EVIDENCE_REMOTE_LABEL[artifact.remote]}</span>
    </RowButton>
  </li>;
}

function decodeText(base64: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(base64), char => char.charCodeAt(0)));
}

function Viewer({ artifact, api }: { artifact: FactoryEvidence; api: ProofApi }) {
  const [content, setContent] = useState<EvidenceGetResult>();
  const [error, setError] = useState<string>();
  const [linking, setLinking] = useState(false);
  const view = artifactView(artifact.contentType);

  useEffect(() => {
    let live = true;
    api.factoryEvidence(artifact.id).then(
      result => { if (live) setContent(result); },
      failure => { if (live) setError(friendlyError(failure, "Couldn't open this artifact.")); },
    );
    return () => { live = false; };
  }, [api, artifact.id]);

  const openInCloud = async () => {
    setLinking(true);
    try {
      const link = await api.factoryEvidenceLink(artifact.id);
      await openExternalUrl(link.url);
      setError(undefined);
    } catch (failure) {
      setError(friendlyError(failure, "Couldn't get a link from Bridge Cloud."));
    } finally {
      setLinking(false);
    }
  };

  const source = content ? `data:${content.contentType};base64,${content.dataBase64}` : undefined;
  return <div aria-label={`Viewer: ${artifact.name}`} className="flex min-h-0 flex-col gap-2 border-t border-border px-3 py-2">
    <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
      <span className="font-mono text-foreground">{artifact.name}</span>
      <span>sha256 {artifact.sha256.slice(0, 12)}</span>
      <span>kept until {keptUntil(artifact.expiresAt)}</span>
      {artifact.remote === "uploaded" && <Button className="ml-auto" size="xs" variant="ghost" disabled={linking} onClick={() => void openInCloud()}>
        <ExternalLink aria-hidden />Open in Bridge Cloud
      </Button>}
    </div>
    {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
    {!content && !error && <SkeletonRegion label={`Opening ${artifact.name}`}><Skeleton className="h-40 w-full" /></SkeletonRegion>}
    {content && view === "image" && <img src={source} alt={artifact.name} className="max-h-[28rem] w-full rounded-card border border-border object-contain" />}
    {content && view === "video" && <video src={source} controls aria-label={artifact.name} className="max-h-[28rem] w-full rounded-card border border-border" />}
    {content && view === "text" && <div className="h-72 min-h-0 rounded-card border border-border bg-muted/40">
      <ScrollArea>
        <pre aria-label={`${artifact.name} contents`} className="px-3 py-2 font-mono text-caption whitespace-pre-wrap">{decodeText(content.dataBase64)}</pre>
      </ScrollArea>
    </div>}
    {content && view === "archive" && <p className="text-caption text-muted-foreground">
      A trace archive ({formatSize(artifact.size)}). Open it in Bridge Cloud, or save it and run <span className="font-mono">npx playwright show-trace</span>.
    </p>}
  </div>;
}
