import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { CLOUD_AGENTS, isAgent } from "../../../shared/cloud-projects/agents";
import { bridgeApi } from "../../api";
import { cloudProjects, type HomeView } from "../../cloudProjects";
import { friendlyError } from "../../errors";

type Project = HomeView["projects"][number];

/** Under a new cloud chat: what its computer starts with, and the one step that would make it better. */
export function CloudDraftNote({ workspaceId, harness, onSetUp, onOpenSettings }: { workspaceId: string | null; harness: string; onSetUp: () => void; onOpenSettings: () => void }) {
  const [found, setFound] = useState<{ home: HomeView; project: Project | undefined } | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    Promise.all([cloudProjects.home(), workspaceId ? bridgeApi.githubStatus(workspaceId).catch(() => null) : null]).then(
      ([home, github]) => {
        if (!live) return;
        const repo = github?.repository ? `${github.repository.owner}/${github.repository.name}`.toLowerCase() : null;
        setFound({ home, project: home.projects.find(entry => entry.repo.toLowerCase() === repo) });
        setError(undefined);
      },
      cause => { if (live) setError(friendlyError(cause, "Couldn't reach Bridge Cloud.")); },
    );
    return () => { live = false; };
  }, [workspaceId]);

  if (error) return <Note><span className="text-destructive">{error}</span></Note>;
  if (!found) return null;
  const settings = <Button variant="link" size="inline" onClick={onOpenSettings}>Cloud settings</Button>;
  if (!found.home.github) return <Note>Sign in your agents and connect GitHub once, before the first cloud chat.<Button variant="link" size="inline" onClick={onOpenSettings}>Set up Cloud</Button></Note>;
  if (!found.project?.setUp) return <Note>This project has no cloud environment yet. An agent can set it up, so that chats start ready.<Button variant="link" size="inline" disabled={!workspaceId} onClick={onSetUp}>Set up</Button></Note>;
  if (isAgent(harness) && !found.home.agents[harness]) return <Note>{CLOUD_AGENTS[harness].name} is not signed in for the cloud yet. The chat asks you for it.{settings}</Note>;
  if (found.project.build === "building") return <Note>The environment is being built. A chat you start now begins without it.{settings}</Note>;
  if (found.project.build === "failed") return <Note>The last build of the environment failed.{settings}</Note>;
  return <Note>The agent works on its own computer and asks here when it needs you.{settings}</Note>;
}

const Note = ({ children }: { children: React.ReactNode }) =>
  <p role="status" className="flex flex-wrap items-center gap-x-2 text-caption text-muted-foreground">{children}</p>;
