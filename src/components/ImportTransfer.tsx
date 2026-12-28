import { AppWindow } from "lucide-react";
import conductor from "@/assets/import/conductor.png";
import orca from "@/assets/import/orca.png";
import superset from "@/assets/import/superset.png";
import t3code from "@/assets/import/t3.png";
import { BridgeGlyph } from "./BridgeGlyph";
import { HarnessMark } from "./harnessMarks";

const icons = new Map(Object.entries({ conductor, orca, superset, t3code }));
const harnesses = new Map(Object.entries({ claude_code: "claude", codex: "codex", opencode: "opencode", cursor: "cursor" }));

export function ImportMark({ tool }: { tool: string }) {
  const harness = harnesses.get(tool);
  const icon = icons.get(tool);
  return <span className="grid size-10 shrink-0 place-items-center" aria-hidden="true" data-tool-mark={tool}>
    {harness ? <HarnessMark harness={harness} size={26} /> : icon
      ? <img src={icon} alt="" width={40} height={40} />
      : <AppWindow size={22} />}
  </span>;
}

export function ImportTransfer({ tool, running = false }: { tool: string; running?: boolean }) {
  const tile = "grid size-11 place-items-center rounded-tile border border-foreground/10 bg-background text-foreground";
  return <span aria-hidden="true" data-transfer={running ? "running" : "done"} className="hidden items-center gap-1.5 @min-[480px]/settings:flex">
    <span className={tile}><ImportMark tool={tool} /></span>
    <svg width="36" height="12" viewBox="0 0 36 12" fill="none" stroke="currentColor" strokeLinecap="round" className="text-foreground/50">
      <path d="M2 6H30" strokeWidth="1.6" strokeDasharray="0.4 4" className={running ? "motion-safe:animate-import-transfer" : undefined} />
      <path d="M29 2l4 4-4 4" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
    <span className={tile}><BridgeGlyph size={30} /></span>
  </span>;
}
