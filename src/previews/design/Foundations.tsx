import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useKit } from "@/components/ui/look";

const surfaces = [
  ["Sidebar", "bg-sidebar"], ["Canvas", "bg-background"], ["Card", "bg-card"], ["Popover", "bg-popover"],
  ["Primary", "bg-primary"], ["Muted", "bg-muted"], ["Border", "bg-border"], ["Focus", "bg-ring"],
  ["Success", "bg-success"], ["Warning", "bg-warning"], ["Info", "bg-info"], ["Destructive", "bg-destructive"],
];

export function Palette() {
  return <div className="grid grid-cols-2 gap-4 @min-[540px]/main:grid-cols-4">
    {surfaces.map(([name, token]) => <div key={name}>
      <div className="overflow-hidden rounded-panel border border-foreground/10"><div className={token}><div className="h-14" /></div></div>
      <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-ui font-medium">{name}</span>
        <code className="text-meta text-muted-foreground">{token}</code>
      </div>
    </div>)}
  </div>;
}

export function Typography() {
  return <div className="space-y-4">
    <p className="font-display text-title font-semibold tracking-tight">Page title</p>
    <p className="text-body font-semibold">Section heading</p>
    <p className="text-ui text-foreground/70">Control labels and row descriptions</p>
    <p className="text-meta text-foreground/65">Metadata and captions</p>
    <p className="text-message">A message in the conversation.</p>
    <code className="block font-mono text-ui">src/components/ui</code>
    <p className="font-reading text-note-title font-semibold">A note’s title</p>
  </div>;
}

export function Geometry() {
  return <div className="grid gap-6 @min-[540px]/main:grid-cols-2">
    <div className="space-y-2">
      {["w-1", "w-2", "w-3", "w-4", "w-6", "w-8"].map(token =>
        <div key={token} className="flex items-center gap-4 text-meta">
          <code className="w-10">{token}</code><div className={token}><div className="h-2 bg-foreground" /></div>
        </div>)}
    </div>
    <div className="grid grid-cols-2 gap-3 text-ui">
      <div className="grid place-items-center rounded-control border border-border">Control</div>
      <div className="grid place-items-center rounded-panel border border-border bg-card">Panel</div>
      <div className="grid place-items-center rounded-float bg-popover shadow-float">Menu</div>
      <div className="grid place-items-center rounded-launcher bg-popover shadow-float">Dialog</div>
    </div>
  </div>;
}

const corners = [
  ["Badge", "rounded-badge"], ["Compact control", "rounded-chip"], ["Control", "rounded-control"], ["Card", "rounded-card"],
  ["Menu", "rounded-float"], ["Dialog", "rounded-launcher"], ["Message", "rounded-bubble"], ["Composer", "rounded-composer"],
];

/** The corner scale by role, with the size each one computes to. */
export function Corners() {
  const kit = useKit();
  const grid = useRef<HTMLDivElement>(null);
  const [sizes, measure] = useState<string[]>([]);
  useEffect(() => {
    measure([...grid.current!.querySelectorAll("[data-corner]")].map(node => {
      const size = getComputedStyle(node).borderTopLeftRadius;
      return parseFloat(size) > 999 ? "Round" : size;
    }));
  }, [kit]);
  return <div ref={grid} className="grid grid-cols-2 gap-4 @min-[540px]/main:grid-cols-4">
    {corners.map(([name, token], index) => <div key={name}>
      <div data-corner={name} className={`h-16 border border-foreground/14 bg-foreground/4 ${token}`} />
      <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-ui font-medium">{name}</span>
        <span className="text-meta tabular-nums text-muted-foreground">{sizes[index]}</span>
      </div>
    </div>)}
  </div>;
}

export function Motion() {
  const [run, replay] = useState(0);
  return <div className="flex flex-wrap items-center gap-6 text-ui">
    <Button variant="outline" onClick={() => replay(run + 1)}>Replay</Button>
    <div key={run} className="flex items-center gap-6">
      <span className="animate-menu-in">Menu</span>
      <span className="animate-row-rise">List row</span>
      <span className="animate-thinking-pulse">Thinking</span>
    </div>
  </div>;
}
