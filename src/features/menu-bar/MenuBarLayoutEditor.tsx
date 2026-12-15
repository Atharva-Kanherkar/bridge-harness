import { useState } from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import type { MenuBarLayoutToken } from "../../protocol/generated/protocol";
import { GhostButton, PrimaryButton, SettingsBlockRow, TextArea, TextButton } from "../../components/settings/kit";
import { layoutExample, layoutTokens, parseLayout } from "./layout";
import { friendlyError } from "../../errors";
import { Button } from "@/components/ui/button";

type Props = { layout: MenuBarLayoutToken[][]; busy: boolean; onSave: (layout: MenuBarLayoutToken[][]) => Promise<void> };
/** Pasted text that is not a layout; a JSON parser's position report says nothing a person can use. */
const UNREADABLE_LAYOUT = "That text isn't a layout. Use Copy layout to get one.";

// A bounded token compositor, following CodexBar's array-of-lines model.
// Layout content is data: it never evaluates scripts or provider expressions.
export function MenuBarLayoutEditor({ layout, busy, onSave }: Props) {
  const [draft, setDraft] = useState(layout);
  const [activeLine, setActiveLine] = useState(0);
  const [transfer, setTransfer] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(layout);
  const customActive = layout.flat().some(token => token !== "space" && token !== "dot");
  function append(token: MenuBarLayoutToken) {
    const lines = draft.length ? draft.map(line => [...line]) : [[]];
    if (lines[activeLine].length < 12) lines[activeLine].push(token);
    setDraft(lines);
  }
  function remove(line: number, index: number) { setDraft(draft.map((items, i) => i === line ? items.filter((_, j) => j !== index) : items)); }
  function move(line: number, index: number, direction: number) {
    setDraft(draft.map((items, i) => {
      if (i !== line) return items;
      const next = [...items];
      [next[index], next[index + direction]] = [next[index + direction], next[index]];
      return next;
    }));
  }
  const applicable = dirty && (draft.length === 0 || draft.flat().some(token => token !== "space" && token !== "dot"));
  // Rows of the surrounding settings group, built from the kit's controls, so
  // the editor reads as part of the page rather than a tool pasted into it.
  return <>
    <SettingsBlockRow label="Start from" description={`${customActive ? "Custom layout is active." : "Standard display is active."} Edit the items below, then Apply layout.`}>
      <div className="flex flex-wrap gap-2">
        <GhostButton disabled={busy} onClick={() => { setDraft([["icon"]]); setActiveLine(0); }}>Icon only</GhostButton>
        <GhostButton disabled={busy} onClick={() => { setDraft([["icon", "space", "used"]]); setActiveLine(0); }}>Icon + used</GhostButton>
        <GhostButton disabled={busy} onClick={() => { setDraft([["icon", "space", "fiveHourUsed"], ["weeklyUsed"]]); setActiveLine(0); }}>Two limits</GhostButton>
      </div>
    </SettingsBlockRow>
    <SettingsBlockRow label="Add items" description={draft.length > 1 ? `Items go on line ${activeLine + 1}. Choose a line below to switch.` : "Up to twelve items per line, and two lines."}>
      <div className="flex flex-wrap gap-1.5" aria-label="Available layout items">
        {layoutTokens.map(token => <Button variant="outline" size="compact" key={token.value}
          disabled={busy || (draft[activeLine]?.length ?? 0) >= 12 || (token.value === "icon" && draft.flat().includes("icon"))}
          onClick={() => append(token.value)}>+ {token.label}</Button>)}
        <Button variant="outline" size="compact" disabled={busy || draft.length >= 2}
          onClick={() => { setDraft(draft.length ? [...draft, []] : [[], []]); setActiveLine(1); }}>+ Line break</Button>
      </div>
      {draft.length > 0 && <div className="mt-3 space-y-2">
        {draft.map((line, lineIndex) => <div key={lineIndex} className="flex flex-wrap items-center gap-1.5 rounded-control bg-foreground/4 p-1.5">
          <Button variant="outline" size="compact" aria-pressed={activeLine === lineIndex} disabled={busy}
            onClick={() => setActiveLine(lineIndex)}>Line {lineIndex + 1}</Button>
          {line.length === 0 && <span className="px-1 text-meta text-muted-foreground">Empty</span>}
          {line.map((token, index) => <span key={`${index}-${token}`} className="inline-flex h-6 items-center gap-0.5 rounded-control bg-foreground/8 pl-2 pr-0.5 text-meta text-foreground">
            {layoutTokens.find(item => item.value === token)!.label}
            <Button variant="ghost" size="icon-compact" disabled={busy || index === 0} aria-label={`Move ${token} left on line ${lineIndex + 1}`} onClick={() => move(lineIndex, index, -1)}><ChevronLeft size={12} aria-hidden="true" /></Button>
            <Button variant="ghost" size="icon-compact" disabled={busy || index === line.length - 1} aria-label={`Move ${token} right on line ${lineIndex + 1}`} onClick={() => move(lineIndex, index, 1)}><ChevronRight size={12} aria-hidden="true" /></Button>
            <Button variant="ghost" size="icon-compact" disabled={busy} aria-label={`Remove ${token} from line ${lineIndex + 1}`} onClick={() => remove(lineIndex, index)}><X size={12} aria-hidden="true" /></Button>
          </span>)}
          {draft.length > 1 && <span className="ml-auto"><TextButton disabled={busy} onClick={() => { setDraft(draft.filter((_, i) => i !== lineIndex)); setActiveLine(0); }}>Remove line</TextButton></span>}
        </div>)}
      </div>}
    </SettingsBlockRow>
    <SettingsBlockRow label="Draft">
      <div className="flex min-h-11 items-center justify-center rounded-control bg-foreground/4 px-3 py-2">
        {draft.length
          ? <pre className="whitespace-pre-wrap text-center font-mono text-caption leading-snug text-foreground">{layoutExample(draft) || "Empty layout"}</pre>
          : <span className="text-meta text-muted-foreground">Uses “Beside the icon” on the Display tab</span>}
      </div>
    </SettingsBlockRow>
    <div className="flex flex-wrap items-center gap-2 py-3">
      <TextButton disabled={busy || !customActive} onClick={() => void onSave([])}>Use standard display</TextButton>
      <span className="flex-1" />
      <TextButton disabled={busy || !dirty} onClick={() => { setDraft(layout); setActiveLine(0); }}>Reset draft</TextButton>
      <PrimaryButton disabled={busy || !applicable} onClick={() => void onSave(draft)}>Apply layout</PrimaryButton>
    </div>
    <details className="group/transfer py-3">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 text-ui text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight size={12} strokeWidth={1.7} aria-hidden="true" className="transition-transform group-open/transfer:rotate-90" />Copy or paste a layout
      </summary>
      <div className="mt-2 space-y-2">
        <TextArea label="Layout JSON" rows={3} value={transfer} placeholder={JSON.stringify(draft)} onChange={setTransfer} />
        <div className="flex flex-wrap gap-2">
          <GhostButton onClick={() => { const text = JSON.stringify(draft); setTransfer(text); void (async () => { try { await navigator.clipboard.writeText(text); setMessage("Layout copied."); } catch { setMessage("Select the layout text above to copy it."); } })(); }}>Copy layout</GhostButton>
          <GhostButton disabled={busy} onClick={() => { try { setDraft(parseLayout(transfer)); setActiveLine(0); setMessage("Layout loaded. Apply to save it."); } catch (error) { setMessage(error instanceof SyntaxError ? UNREADABLE_LAYOUT : friendlyError(error, UNREADABLE_LAYOUT)); } }}>Load pasted layout</GhostButton>
        </div>
      </div>
      {message && <p role="status" className="mt-2 text-meta text-muted-foreground">{message}</p>}
    </details>
  </>;
}
