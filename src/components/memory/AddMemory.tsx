import { useState } from "react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SelectField } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { MemoryProject } from "../../types";
import { ACCOUNT_SCOPE, bodyLength, KIND_OPTIONS, MAX_MEMORY_BODY_CHARS } from "./model";

/** Says one thing to remember, what it is and who should know it. A reply sent
 *  here with "Remember this" arrives whole, to cut down; nothing is saved
 *  until Save. */
export function AddMemory({ draft = "", projects, onSave, onClose }: {
  draft?: string;
  projects: readonly MemoryProject[];
  /** Answers whether it was saved. */
  onSave: (body: string, kind: string, scopeKey: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const [body, setBody] = useState(draft);
  const [kind, setKind] = useState("preference");
  const [scopeKey, setScopeKey] = useState(ACCOUNT_SCOPE);
  const [busy, setBusy] = useState(false);
  const length = bodyLength(body);
  const over = length > MAX_MEMORY_BODY_CHARS;
  const blocked = busy || length === 0 || over;
  const save = async () => {
    setBusy(true);
    if (await onSave(body, kind, scopeKey)) onClose(); else setBusy(false);
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent aria-label="Add a memory" className="max-w-lg" showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>Add a memory</DialogTitle>
        <DialogDescription>{draft ? "This is the whole reply. Cut it down to the one rule or fact worth keeping." : "Tell Bridge one thing about you or how you work."}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-4 px-4 pb-2 sm:px-6">
        <div>
          <Textarea autoFocus rows={4} aria-label="New memory" placeholder="I like short answers with an example." value={body} disabled={busy} onChange={event => setBody(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !blocked) { event.preventDefault(); void save(); } }} />
          <p className={cn("mt-1.5 text-right text-meta tabular-nums", over ? "text-destructive" : "text-foreground/65")}>{over && "Shorten it; nothing is cut for you. "}{length} / {MAX_MEMORY_BODY_CHARS}</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div><p className="mb-1.5 text-meta font-medium text-foreground/65">Type</p><SelectField label="Type" value={kind} disabled={busy} onChange={setKind} options={KIND_OPTIONS} /></div>
          <div><p className="mb-1.5 text-meta font-medium text-foreground/65">Who should know it</p><SelectField label="Who should know it" value={scopeKey} disabled={busy} onChange={setScopeKey}
            options={[{ value: ACCOUNT_SCOPE, label: "Every chat" }, ...projects.map(project => ({ value: project.scopeKey, label: project.name }))]} /></div>
        </div>
      </div>
      <DialogFooter variant="bare" className="items-center">
        <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
        <Button loading={busy} disabled={blocked} onClick={() => void save()}>Save</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
