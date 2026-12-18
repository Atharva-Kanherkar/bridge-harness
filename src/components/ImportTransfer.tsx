import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { BridgeGlyph } from "./BridgeGlyph";
import { HarnessMark } from "./harnessMarks";

const FLIGHTS = 6;

const TOOLS: Record<string, { label: string; harness?: string }> = {
  claude_code: { label: "Claude Code", harness: "claude" },
  codex: { label: "Codex", harness: "codex" },
  opencode: { label: "OpenCode", harness: "opencode" },
  conductor: { label: "Conductor" },
  t3code: { label: "T3 Code" },
  orca: { label: "Orca" },
  superset: { label: "Superset" },
};

export function ImportTransfer({ tool, done = false }: { tool: string; done?: boolean }) {
  const source = TOOLS[tool] ?? { label: tool };
  return <div className="import-transfer flex items-center gap-3" data-transfer={done ? "done" : "running"}>
    <Tile label={source.label}>
      {source.harness
        ? <HarnessMark harness={source.harness} size={26} />
        : <span className="text-title font-semibold text-muted-foreground" data-tool-initial={tool}>{source.label.slice(0, 1)}</span>}
    </Tile>
    <div data-import-lane="" className="relative h-16 min-w-0 flex-1" aria-hidden="true">
      <svg className="absolute inset-0 h-full w-full overflow-visible" viewBox="0 0 100 64" preserveAspectRatio="none">
        <path className="import-transfer-path" d="M 2 46 Q 50 2 98 46" fill="none" vectorEffect="non-scaling-stroke" />
      </svg>
      {!done && Array.from({ length: FLIGHTS }, (_, index) => <span
        key={index}
        className="import-transfer-flight"
        style={{ animationDelay: `${(index * 2.4) / FLIGHTS}s` }}
      >
        <span className="import-transfer-arc" style={{ animationDelay: `${(index * 2.4) / FLIGHTS}s` }}>
          <span className="import-transfer-card" style={{ animationDelay: `${(index * 2.4) / FLIGHTS}s` }}>
            <i /><i /><i />
          </span>
        </span>
      </span>)}
    </div>
    <Tile label="Bridge" target done={done}>
      <BridgeGlyph size={26} />
    </Tile>
  </div>;
}

function Tile({ label, target = false, done = false, children }: { label: string; target?: boolean; done?: boolean; children: ReactNode }) {
  return <div className="flex w-20 shrink-0 flex-col items-center gap-1.5">
    <div className={target ? "import-transfer-tile import-transfer-target" : "import-transfer-tile"}>
      {children}
      {done && <span className="import-transfer-check" aria-hidden="true"><Check size={11} strokeWidth={3} /></span>}
    </div>
    <span className="max-w-full truncate text-meta text-muted-foreground">{label}</span>
  </div>;
}
