import { useRef, useState } from "react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";

type Step = "commit" | "push" | "pr";
type Approval = { id: string; statement: string; base?: string };

/** Person-initiated operations stay separate: a prepared approval is never retried. */
export function GitActions({ sessionId, branch, dirtyFiles, turnActive, onChanged, remoteReady, onRemoteChange, onlyPullRequest = false }: {
  sessionId: string; branch?: string | null; dirtyFiles?: number | null; turnActive: boolean;
  onChanged: () => void; remoteReady?: boolean; onRemoteChange?: (ready: boolean) => void; onlyPullRequest?: boolean;
}) {
  const [step, setStep] = useState<Step>();
  const [approval, setApproval] = useState<Approval>();
  const [message, setMessage] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [base, setBase] = useState("");
  const [draft, setDraft] = useState(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const run = async (action: () => Promise<void>) => {
    if (lock.current || turnActive) return;
    lock.current = true; setBusy(true); setError("");
    try { await action(); } catch (e) { setError(friendlyError(e, "The action failed. Try again.")); }
    finally { lock.current = false; setBusy(false); }
  };
  const open = (next: Step) => { if (lock.current) return; setStep(next); setApproval(undefined); setError(""); };
  const commit = () => void run(async () => {
    const response = await bridgeApi.commitSessionChanges(sessionId, message);
    if (response.status === "refused") { setError([response.message, response.hookOutput].filter(Boolean).join("\n")); return; }
    setResult(`Committed ${response.sha.slice(0, 7)} · ${response.filesChanged} files, +${response.insertions} −${response.deletions}`);
    onRemoteChange?.(false);
    setMessage(""); setStep(undefined); onChanged();
  });
  const prepare = (which: "push" | "pr") => void run(async () => {
    setApproval(undefined);
    const response = which === "push" ? await bridgeApi.preparePushSessionBranch(sessionId) : await bridgeApi.prepareOpenPullRequest(sessionId, title, body, draft, base || undefined);
    if (response.status === "refused") {
      if (which === "pr" && (response.reason === "remote_branch_not_at_head" || response.reason === "branch_not_on_remote")) onRemoteChange?.(false);
      setError([response.message, "detail" in response ? response.detail : undefined].filter(Boolean).join("\n")); return;
    }
    setApproval({ id: response.approvalId, statement: response.statement, base: "base" in response ? response.base : undefined });
  });
  const confirm = () => void run(async () => {
    if (!approval || (step !== "push" && step !== "pr")) return;
    const token = approval; setApproval(undefined);
    if (step === "push") {
      const response = await bridgeApi.pushSessionBranch(sessionId, token.id);
      if (response.status === "refused") { setError([response.message, response.detail, response.hookOutput, "Prepare and confirm again."].filter(Boolean).join("\n")); return; }
      setResult(`Pushed ${response.branch} to ${response.remote}`);
      onRemoteChange?.(true);
    } else {
      const response = await bridgeApi.openPullRequest(sessionId, token.id, title, body, draft, token.base!);
      if (response.status === "refused") { setError([response.message, response.detail, "Prepare and confirm again."].filter(Boolean).join("\n")); return; }
      setResult(response.status === "created" || response.status === "existing" ? [`Pull request #${response.pullRequest.number} ${response.status === "existing" ? "linked" : "opened"}`, response.status === "created" ? response.notice : undefined].filter(Boolean).join("\n") : response.notice);
    }
    setStep(undefined); onChanged();
  });
  return <div className="my-2 grid gap-2">
    <div className="flex flex-wrap gap-2">
      {!onlyPullRequest && <><Button variant="outline" size="xs" disabled={busy || turnActive || dirtyFiles == null || dirtyFiles === 0 || !branch} onClick={() => open("commit")}>Commit</Button><Button variant="outline" size="xs" disabled={busy || turnActive} onClick={() => { open("push"); prepare("push"); }}>Push</Button></>}
      <Button variant="outline" size="xs" disabled={busy || turnActive || remoteReady === false} onClick={() => open("pr")}>Open pull request</Button>
    </div>
    {turnActive ? <p className="text-caption text-muted-foreground">A turn is running</p> : !onlyPullRequest && dirtyFiles === 0 ? <p className="text-caption text-muted-foreground">Nothing to commit</p> : null}
    {!turnActive && remoteReady === false && <p className="text-caption text-muted-foreground">Push first</p>}
    {step === "commit" && <div className="grid gap-2"><p className="text-caption text-muted-foreground">Commits all {dirtyFiles} uncommitted files on {branch}, including any this chat did not make.</p><Input aria-label="Commit message" value={message} onChange={e => setMessage(e.target.value)} /><Button variant="default" size="xs" disabled={busy || turnActive || !message.trim()} onClick={commit}>Commit changes</Button></div>}
    {step === "pr" && !approval && <div className="grid gap-2"><Input aria-label="Pull request title" placeholder="Title" value={title} onChange={e => setTitle(e.target.value)} /><Textarea aria-label="Pull request body" placeholder="Body" value={body} onChange={e => setBody(e.target.value)} /><Input aria-label="Base branch" placeholder="Default branch" value={base} onChange={e => setBase(e.target.value)} /><label className="flex items-center gap-2 text-caption"><Checkbox checked={draft} onCheckedChange={value => setDraft(value === true)} />Draft</label><Button variant="outline" size="xs" disabled={busy || turnActive || !title.trim()} onClick={() => prepare("pr")}>Prepare pull request</Button></div>}
    {approval && <div className="grid gap-2"><p className="whitespace-pre-wrap text-ui">{approval.statement}</p><Button variant="default" size="xs" disabled={busy || turnActive} onClick={confirm}>{step === "push" ? "Confirm push" : "Confirm pull request"}</Button></div>}
    {step === "push" && !approval && error && <Button variant="outline" size="xs" disabled={busy || turnActive} onClick={() => prepare("push")}>Prepare push again</Button>}
    {error && <p role="alert" className="whitespace-pre-wrap text-caption text-destructive">{error}</p>}
    {result && <p role="status" className="text-caption text-muted-foreground">{result}</p>}
  </div>;
}
