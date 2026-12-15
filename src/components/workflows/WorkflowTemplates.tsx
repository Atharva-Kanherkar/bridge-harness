import { createElement, useEffect, useState } from "react";
import { PencilLine, ScanLine } from "lucide-react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { WorkflowTemplate } from "../../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { ErrorNote } from "./parts";
import { triggerSummary } from "./format";
import { workflowGlyph } from "./glyphs";
import { SkeletonCards } from "@/components/ui/skeleton";

const capitalized = (app: string) => app.replace(/\b\w/g, letter => letter.toUpperCase());

/** Why a template cannot be tried yet, or null. */
export function templateBlocker(template: WorkflowTemplate): string | null {
  if (template.missing.length > 0) return `Connect ${template.missing.map(capitalized).join(" and ")} in Claude first.`;
  if (template.needsProject) return "Choose a project with Customize.";
  return null;
}

/**
 * Ready-made workflows. Each is a draft: Try it saves it unapproved and runs
 * it dry (every write is a preview), Customize opens it in the editor. Nothing
 * runs for real until the person approves it.
 */
export function WorkflowTemplates({ busy, onTry, onCustomize }: {
  busy: boolean;
  onTry: (template: WorkflowTemplate) => void;
  onCustomize: (template: WorkflowTemplate) => void;
}) {
  const [templates, setTemplates] = useState<WorkflowTemplate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    bridgeApi.listWorkflowTemplates()
      .then(list => { if (current) setTemplates(list.templates); })
      .catch(reason => { if (current) { setError(friendlyError(reason, "Couldn't load the workflow templates.")); setTemplates([]); } });
    return () => { current = false; };
  }, []);

  if (templates === null) {
    return <SkeletonCards label="Loading templates" count={6} className="mt-6" cardClassName="h-32" />;
  }
  return <div className="mt-6">
    <p className="max-w-2xl text-ui leading-relaxed text-foreground/70">Try one first: it runs as a dry run, so every change it would make is only shown to you. Nothing runs for real until you approve it.</p>
    <div className="mt-3 grid gap-x-10 @min-[760px]/main:grid-cols-2">{templates.map(template => {
      const blocker = templateBlocker(template);
      const facts = [triggerSummary(template.definition.trigger), ...template.needs.map(app => `${capitalized(app)}, read only`), template.needsProject ? "a project" : null].filter(Boolean);
      return <article key={template.id} aria-label={template.name} className="flex gap-4 border-b border-foreground/8 py-5">
        {createElement(workflowGlyph({ name: template.name, trigger: template.definition.trigger }), { size: 17, strokeWidth: 1.6, "aria-hidden": true, className: "mt-0.5 shrink-0 text-foreground/68" })}
        <div className="flex min-w-0 flex-1 flex-col">
          <h3 className="text-ui font-medium text-foreground">{template.name}</h3>
          <p className="mt-1 text-ui leading-relaxed text-foreground/70">{template.description}</p>
          <p className="mt-1.5 mb-3 text-meta text-foreground/65">{facts.join(" · ")}</p>
          {blocker && <p className="-mt-2 mb-3 text-meta text-foreground">{blocker}</p>}
          <div className="mt-auto flex flex-wrap gap-1.5">
            <Button variant="outline" disabled={busy || !template.ready} onClick={() => onTry(template)}><ScanLine aria-hidden="true"/>Try it (dry run)</Button>
            <Button variant="ghost" disabled={busy} onClick={() => onCustomize(template)}><PencilLine aria-hidden="true"/>Customize</Button>
          </div>
        </div>
      </article>;
    })}</div>
    <ErrorNote message={error}/>
  </div>;
}
