import { useEffect, useRef, useState } from "react";
import { cloudProjects, type ProjectView } from "../../cloudProjects";
import { needsPerson, ProjectNeeds } from "./ProjectNeeds";

const LOOK_MS = 3_000;

/** What a cloud chat's agent waits for, above the composer. It is there while
 *  the chat works, and gone once everything is answered. */
export function CloudChatNeeds({ sessionId, sessionStatus }: { sessionId: string; sessionStatus: string }) {
  const [project, setProject] = useState<ProjectView | null>(null);
  // Counts the person's answers, so a look that began before one does not bring the old state back.
  const answers = useRef(0);
  const busy = sessionStatus === "working" || sessionStatus === "waiting";

  useEffect(() => {
    if (!busy) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      const before = answers.current;
      // A chat the server does not know yet, or cannot be asked about now, is asked about again.
      const view = await cloudProjects.chat(sessionId).catch(() => null);
      if (!live) return;
      if (view && before === answers.current) setProject(view.project);
      timer = setTimeout(() => void look(), LOOK_MS);
    };
    void look();
    return () => { live = false; clearTimeout(timer); };
  }, [sessionId, busy]);

  if (!busy || !project || !needsPerson(project)) return null;
  return <div data-own-look="" className="mx-auto mb-1 max-w-conversation-frame px-4 sm:px-8">
    <section aria-label="The agent needs you" className="max-h-[min(60vh,560px)] overflow-y-auto rounded-panel border border-border bg-card px-4 py-3.5">
      <ProjectNeeds project={project} onChange={view => { answers.current++; setProject(view); }} />
    </section>
  </div>;
}
