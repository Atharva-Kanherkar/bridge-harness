import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { CLOUD_AGENTS, isAgent } from "../../../shared/cloud-projects/agents";
import { SETUP_ORDER } from "../../../shared/cloud-projects/setup-progress";
import { bridgeApi } from "../../api";
import { cloudProjects, type HomeView } from "../../cloudProjects";
import { friendlyError } from "../../errors";

/** How often the line looks again while an agent sets the project up. */
const LOOK_MS = 5_000;

/** Under a new cloud chat: what its computer starts with, and the one step that would make it better. */
export function CloudDraftNote({ workspaceId, harness, onSetUp, onOpenSettings }: { workspaceId: string | null; harness: string; onSetUp: () => void; onOpenSettings: () => void }) {
  const [found, setFound] = useState<{ workspaceId: string | null; repo: string | null }>();
  const [home, setHome] = useState<HomeView | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    (workspaceId ? bridgeApi.githubStatus(workspaceId).catch(() => null) : Promise.resolve(null)).then(github => {
      if (live) setFound({ workspaceId, repo: github?.repository ? `${github.repository.owner}/${github.repository.name}`.toLowerCase() : null });
    });
    return () => { live = false; };
  }, [workspaceId]);
  useEffect(() => {
    let live = true;
    let busy = false;
    let next: ReturnType<typeof setTimeout> | undefined;
    const look = (): Promise<void> => cloudProjects.home().then(
      view => {
        if (!live) return;
        busy = view.projects.some(entry => entry.step !== undefined);
        setHome(view);
        setError(undefined);
      },
      cause => { if (live) setError(friendlyError(cause, "Couldn't reach Bridge Cloud.")); },
    ).then(() => { if (live && busy) next = setTimeout(() => void look(), LOOK_MS); });
    void look();
    return () => { live = false; clearTimeout(next); };
  }, [workspaceId]);

  if (error) return <Note><span className="text-destructive">{error}</span></Note>;
  if (!home || found?.workspaceId !== workspaceId) return null;
  const project = home.projects.find(entry => entry.repo.toLowerCase() === found.repo);
  const settings = <Button variant="link" size="inline" onClick={onOpenSettings}>Cloud settings</Button>;
  if (!home.github) return <Note>Sign in your agents and connect GitHub once, before the first cloud chat.<Button variant="link" size="inline" onClick={onOpenSettings}>Set up Cloud</Button></Note>;
  if (project?.step !== undefined) return <Note>Setting up, {project.step} of {SETUP_ORDER.length}. A chat you start now begins without it.</Note>;
  if (!project?.setUp) return <Note>This project has no cloud environment yet. An agent can set it up, so that chats start ready.<Button variant="link" size="inline" disabled={!workspaceId} onClick={onSetUp}>Set up</Button></Note>;
  if (isAgent(harness) && !home.agents[harness]) return <Note>{CLOUD_AGENTS[harness].name} is not signed in for the cloud yet. The chat asks you for it.{settings}</Note>;
  if (project.build === "building") return <Note>The environment is being built. A chat you start now begins without it.{settings}</Note>;
  if (project.build === "failed") return <Note>The last build of the environment failed.{settings}</Note>;
  return <Note>The agent works on its own computer and asks here when it needs you.{settings}</Note>;
}

const Note = ({ children }: { children: React.ReactNode }) =>
  <p role="status" className="flex flex-wrap items-center gap-x-2 text-caption text-muted-foreground">{children}</p>;
