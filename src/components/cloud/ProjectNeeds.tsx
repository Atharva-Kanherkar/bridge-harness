import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cloudProjects, type CloudRequest, type ProjectView } from "../../cloudProjects";
import { friendlyError } from "../../errors";
import { openInSystemBrowser } from "../../externalLinks";
import { Needs } from "./Needs";

/** Whether a cloud project waits for the person. */
export const needsPerson = (project: ProjectView): boolean => project.phase === "signin" || project.requests.length > 0;

/** What a cloud project waits for: the Claude sign-in, keys, websites and questions. */
export function ProjectNeeds({ project, onChange }: { project: ProjectView; onChange: (project: ProjectView) => void }) {
  const { busy, error, act } = useProjectAction(onChange);
  return <div className="space-y-6">
    {error && <p role="alert" className="text-meta text-destructive">{error}</p>}
    {project.phase === "signin" && <ClaudeSignIn link={project.claudeLink} busy={busy} onSignIn={code => act(() => cloudProjects.signInToClaude(project.id, code))} />}
    {project.requests.length > 0 && <Needs requests={project.requests} busy={busy}
      onKeys={values => act(() => cloudProjects.setKeys(project.id, values))}
      onAnswer={(requests, text) => void act(() => answerAll(project.id, requests, text))} />}
  </div>;
}

async function answerAll(id: string, requests: readonly CloudRequest[], text: string | null): Promise<ProjectView> {
  let view: ProjectView | undefined;
  for (const request of requests) view = await cloudProjects.answer(id, request.id, text);
  return view ?? cloudProjects.read(id);
}

/** Runs one change at a time and hands on what the project looks like after it. */
export function useProjectAction(onChange: (project: ProjectView) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function act(action: () => Promise<ProjectView>): Promise<boolean> {
    setBusy(true);
    try {
      onChange(await action());
      setError(undefined);
      return true;
    } catch (cause) {
      setError(friendlyError(cause, "That did not work. Try again."));
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, act };
}

function ClaudeSignIn({ link, busy, onSignIn }: { link: string | null; busy: boolean; onSignIn: (code?: string) => Promise<boolean> }) {
  const [code, setCode] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (code.trim() && await onSignIn(code)) setCode("");
  }
  return <form aria-label="Sign in to Claude" className="space-y-3" onSubmit={event => void submit(event)}>
    <div>
      <p className="text-ui font-medium text-foreground">Sign in to Claude</p>
      <p className="mt-1 text-meta leading-relaxed text-foreground/65">The agent works on your own Claude plan. Open the page, approve, and paste the code it shows. This happens once for each project.</p>
    </div>
    <div className="flex flex-wrap gap-1.5">
      <Button variant={code ? "outline" : "default"} disabled={!link || busy} onClick={() => link && void openInSystemBrowser(link)}>Open Claude</Button>
      <Button variant="ghost" disabled={busy} onClick={() => void onSignIn()}>New link</Button>
    </div>
    <div className="flex max-w-lg gap-1.5">
      <Input value={code} onChange={event => setCode(event.currentTarget.value)} aria-label="Code from Claude" placeholder="Code from Claude" autoComplete="off" spellCheck={false} mono />
      <Button type="submit" loading={busy} disabled={busy || !code.trim()}>Continue</Button>
    </div>
  </form>;
}
