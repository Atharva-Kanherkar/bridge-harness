import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { ExportTasteRulesResult, ImportTasteRulesResult } from "../../protocol/generated/protocol";
import { useLatest } from "../../useLatest";
import { count } from "./model";
import { placeLabel } from "./RuleRow";

const START = "<!-- bridge:taste:start v1 -->";
const END = "<!-- bridge:taste:end -->";

/** The managed section of a file's text, as export writes it. */
const section = (text: string) => {
  const start = text.indexOf(START);
  const end = text.indexOf(END, start);
  return start < 0 || end < 0 ? "" : text.slice(start, end + END.length);
};

/** A project's rules out to its instruction files and back. Nothing is written
 *  or applied without a click, and Bridge never commits. */
export function RuleFiles({ scopeKey, onChanged, onError }: { scopeKey: string; onChanged: () => void; onError: (message: string) => void }) {
  const [preview, setPreview] = useState<ExportTasteRulesResult>();
  const [plan, setPlan] = useState<ImportTasteRulesResult>();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string>();
  const report = useLatest(onError);
  const run = async (work: () => Promise<void>, failure: string) => {
    setBusy(true); setDone(undefined);
    try { await work(); } catch (cause) { onError(friendlyError(cause, failure)); } finally { setBusy(false); }
  };
  useEffect(() => {
    let active = true;
    void bridgeApi.exportTasteRules({ scopeKey, write: false })
      .then(found => { if (active) setPreview(found); })
      .catch(cause => { if (active) report.current(friendlyError(cause, "Couldn't read this project's files.")); });
    return () => { active = false; };
  }, [scopeKey, report]);
  if (!preview) return <div role="status" aria-label="Reading the files" className="flex flex-col gap-2.5 pb-6"><Skeleton className="w-1/3" /><Skeleton index={1} className="w-3/5" /></div>;
  const checkout = preview.checkouts.find(item => item.workspaceId === preview.workspaceId);
  const changed = preview.files.filter(file => file.changed);
  return <div aria-label={`Rule files for ${placeLabel(scopeKey)}`} role="group" className="mb-8 border-y border-foreground/8 py-4 text-ui">
    <p className="text-foreground/70">Tools outside Bridge follow your rules too when they are in these files, in <span className="font-mono text-caption text-foreground wrap-anywhere">{checkout?.path}</span>. Bridge writes only between its own markers and never commits.</p>
    {preview.files.map(file => <div key={file.path} className="mt-4">
      <p className="flex flex-wrap items-baseline gap-x-2"><span className="font-mono text-caption text-foreground">{file.path}</span> <span className="text-meta text-foreground/65">{file.changed ? (file.before ? "will be updated" : "will be created") : "up to date"}</span></p>
      {file.changed && <pre className="mt-2 max-h-48 overflow-auto rounded-control bg-foreground/4 px-3 py-2 text-meta whitespace-pre-wrap">{section(file.after)}</pre>}
    </div>)}
    <div className="mt-4 flex flex-wrap items-center justify-end gap-1.5">
      {done && <span role="status" className="mr-auto text-meta text-foreground/65">{done}</span>}
      <Button variant="ghost" disabled={busy} onClick={() => void run(async () => {
        setPlan(await bridgeApi.importTasteRules({ scopeKey, workspaceId: preview.workspaceId, apply: false }));
      }, "Couldn't read the files back.")}>Read back from files</Button>
      <Button variant="outline" disabled={busy || changed.length === 0} onClick={() => void run(async () => {
        setPreview(await bridgeApi.exportTasteRules({ scopeKey, workspaceId: preview.workspaceId, write: true }));
        setDone(`Wrote ${changed.map(file => file.path).join(", ")}.`);
      }, "Couldn't write the files.")}>Write files</Button>
    </div>
    {plan && <div role="group" aria-label="What the files would change" className="mt-4 grid gap-1 border-t border-foreground/8 pt-4">
      {plan.added.length + plan.updated.length + plan.missing.length === 0
        ? <p className="text-foreground/65">The files say what your rules say.</p>
        : <>
          {plan.added.map(body => <p key={`add-${body}`}><span className="text-foreground/65">New</span> {body}</p>)}
          {plan.updated.map(update => <p key={`edit-${update.recordId}`}><span className="text-foreground/65">Changed</span> {update.body}</p>)}
          {plan.missing.length > 0 && <p className="text-foreground/65">{count(plan.missing.length, "rule is", "rules are")} not in the files. Nothing is deleted; pause them here if you meant to.</p>}
          {(plan.added.length > 0 || plan.updated.length > 0) && <div className="flex justify-end">
            <Button variant="outline" disabled={busy} onClick={() => void run(async () => {
              await bridgeApi.importTasteRules({ scopeKey, workspaceId: preview.workspaceId, apply: true });
              setPlan(undefined);
              setDone("Your rules now match the files.");
              onChanged();
            }, "Couldn't apply what the files say.")}>Apply</Button>
          </div>}
        </>}
    </div>}
  </div>;
}
