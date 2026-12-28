import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { AddTasteRuleParams } from "../../protocol/generated/protocol";
import { ACCOUNT_SCOPE } from "./model";
import { placeLabel, RULE_KIND, type RuleKind } from "./RuleRow";

const OTHER = "other";
const LABEL = "mb-1.5 text-meta font-medium text-foreground/65";

/** Writes a rule, active at once. `scopeKey` is the place on screen. */
export function NewRule({ scopeKey, places, onSave, onClose }: {
  scopeKey: string;
  /** The projects to offer; any other one can be typed. */
  places: readonly string[];
  /** Answers whether it was saved. */
  onSave: (rule: AddTasteRuleParams) => Promise<boolean>;
  onClose: () => void;
}) {
  const [body, setBody] = useState("");
  const [kind, setKind] = useState<RuleKind>("code_prefer");
  const [place, setPlace] = useState(scopeKey);
  const [repository, setRepository] = useState("");
  const [paths, setPaths] = useState("");
  const [busy, setBusy] = useState(false);
  const typed = repository.trim().replace(/^project:/, "");
  const blocked = busy || !body.trim() || (place === OTHER && !typed);
  const save = async () => {
    setBusy(true);
    const saved = await onSave({
      scopeKey: place === OTHER ? `project:${typed}` : place,
      kind,
      body: body.trim(),
      pathGlobs: paths.split(",").map(path => path.trim()).filter(Boolean),
    });
    if (saved) onClose(); else setBusy(false);
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent aria-label="New rule" className="max-w-lg" showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>New rule</DialogTitle>
        <DialogDescription>Say how you want something done.</DialogDescription>
      </DialogHeader>
      <div className="grid gap-4 px-4 pb-2 sm:px-6">
        <Textarea autoFocus rows={3} aria-label="Rule" placeholder="Use plain words in error messages." value={body} disabled={busy} onChange={event => setBody(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !blocked) { event.preventDefault(); void save(); } }} />
        <div className="grid gap-4 sm:grid-cols-2">
          <div><p className={LABEL}>Who follows it</p><SelectField label="Who follows it" value={kind} disabled={busy} onChange={next => setKind(next as RuleKind)} options={Object.entries(RULE_KIND).map(([value, label]) => ({ value, label }))} /></div>
          <div><p className={LABEL}>Where</p><SelectField label="Where" value={place} disabled={busy} onChange={setPlace}
            options={[ACCOUNT_SCOPE, ...places].map(value => ({ value, label: placeLabel(value) })).concat({ value: OTHER, label: "Another repository" })} /></div>
        </div>
        {place === OTHER && <div><p className={LABEL}>Repository</p><Input aria-label="Repository" placeholder="owner/repo" value={repository} disabled={busy} onChange={event => setRepository(event.target.value)} /></div>}
        <div><p className={LABEL}>Only in these paths</p><Input aria-label="Paths" placeholder="src/**, tests/** (empty: everywhere)" value={paths} disabled={busy} onChange={event => setPaths(event.target.value)} /></div>
      </div>
      <DialogFooter variant="bare" className="items-center">
        <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
        <Button loading={busy} disabled={blocked} onClick={() => void save()}>Save rule</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
