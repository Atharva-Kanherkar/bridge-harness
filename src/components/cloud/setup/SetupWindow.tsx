import { useLayoutEffect, useRef, type ReactNode } from "react";
import { clsx } from "clsx";
import { motion } from "framer-motion";
import { Badge } from "@/components/ui/badge";
import { ListRow } from "@/components/ui/list-row";
import { COMPUTER_PARTS, type SetupNeed, type SetupProgress } from "../../../../shared/cloud-projects/setup-progress";
import { Globe, KeyRound } from "lucide-react";
import type { ConversationItem } from "../../../conversation";
import { BRIDGE_EASE, useMotionTransition } from "../../../motion";
import { SetupMark } from "./SetupMark";
import { computerParts, madeOf, ran, readFiles, type TerminalLine } from "./setupView";

/** A window on the cloud computer. The next one rises over the one before. */
export function SetupWindow({ title, children }: { title: string; children: ReactNode }) {
  const rise = useMotionTransition(0.8);
  return <motion.div role="group" aria-label={title} data-setup-window={title}
    initial={{ opacity: 0, y: 64, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -4, scale: 0.95, transition: { duration: rise.duration ? 0.2 : 0 } }} transition={{ ...rise, ease: BRIDGE_EASE }}
    className="absolute inset-0 flex origin-bottom flex-col overflow-clip rounded-panel border border-foreground/12 bg-card/90 shadow-float @min-[600px]/setup:-bottom-3">
    <div className="flex h-8 shrink-0 items-center gap-1.5 px-3">
      {[0, 1, 2].map(dot => <span key={dot} aria-hidden="true" className="size-2 rounded-full bg-foreground/16" />)}
      <span className="flex-1 truncate pr-9 text-center text-meta text-foreground/65">{title}</span>
    </div>
    <div className="relative min-h-0 flex-1">{children}</div>
  </motion.div>;
}

/** What scrolls in a window, when the person reads it or fills it in. */
export const Scrolled = ({ children }: { children: ReactNode }) => <div className="absolute inset-0 overflow-y-auto overscroll-contain px-5 pb-6">{children}</div>;

/** Lines that move up as new ones come, like a terminal. */
function Roll({ count, foot = false, children }: { count: number; foot?: boolean; children: ReactNode }) {
  const view = useRef<HTMLDivElement>(null);
  const lines = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!view.current || !lines.current) return;
    const over = Math.max(0, lines.current.offsetHeight - view.current.clientHeight);
    lines.current.style.transform = `translateY(${-over}px)`;
    view.current.classList.toggle("setup-roll", over > 0);
  }, [count]);
  return <div ref={view} className={clsx("absolute inset-x-0 top-0 overflow-hidden", foot ? "bottom-14" : "bottom-3")}>
    <div ref={lines} className="px-4 pb-4 pt-1 font-mono text-meta leading-5.5 transition-transform duration-500 ease-out-bridge">{children}</div>
  </div>;
}

const TONES: Record<TerminalLine["tone"], string> = {
  command: "text-foreground before:text-foreground/50 before:content-['›_']",
  output: "text-foreground/65",
  good: "text-foreground/85 before:text-success before:content-['✓_']",
  bad: "text-destructive",
};
export function TerminalView({ lines }: { lines: readonly TerminalLine[] }) {
  return <Roll count={lines.length}>
    {lines.length === 0 && <p className={clsx("animate-thinking-pulse", TONES.command)} />}
    {lines.map((line, at) => <p key={at} className={clsx("truncate whitespace-pre", TONES[line.tone])}>{line.text}</p>)}
  </Roll>;
}

export function ReadView({ calls }: { calls: readonly ConversationItem[] }) {
  const files = readFiles(calls);
  const names = madeOf(calls);
  return <>
    <Roll count={files.length} foot>
      {files.map((file, at) => <p key={at} className={clsx("-mx-2 truncate rounded-control px-2 transition-colors duration-300", at === files.length - 1 ? "bg-foreground/7 text-foreground" : "text-foreground/65")}>{file}</p>)}
    </Roll>
    {names.length > 0 && <div className="absolute inset-x-4 bottom-6 flex flex-wrap gap-1.5">{names.map(name => <span key={name} className="animate-insight-rise"><Badge variant="muted">{name}</Badge></span>)}</div>}
  </>;
}

export function ComputerView({ progress }: { progress: SetupProgress }) {
  const { specs } = progress;
  const ready = computerParts(progress);
  return <div className="px-5 pt-3">
    <p className="font-display text-title font-semibold tracking-tight text-foreground">{specs?.system ?? "A computer of its own"}</p>
    <p className="mt-0.5 flex min-h-5 gap-5 text-ui text-foreground/65">
      {specs && <><span>{specs.cpus} CPUs</span><span>{specs.memoryGb} GB memory</span><span>{specs.diskGb} GB disk</span></>}
    </p>
    <ul className="mt-4">
      {COMPUTER_PARTS.slice(0, ready + 1).map((part, at) => <li key={part} className="flex h-10 animate-insight-rise items-center justify-between border-t border-foreground/8 text-ui text-foreground">
        {part}<SetupMark mark={at < ready ? "done" : progress.state === "working" ? "running" : "paused"} />
      </li>)}
    </ul>
  </div>;
}

const ANSWERS: Record<SetupNeed["state"], string> = { open: "Waiting for you", given: "Given", refused: "Skipped" };
export function NeedsView({ needs, over }: { needs: readonly SetupNeed[]; over: boolean }) {
  return <Scrolled>
    {needs.length === 0 && <p className="pt-3 text-ui text-foreground/65">This project needs no keys and no websites.</p>}
    {needs.map(need => <ListRow key={`${need.kind}-${need.name}`} density="compact" icon={need.kind === "key" ? KeyRound : Globe} title={<span className="font-mono">{need.name}</span>} end={over && need.state === "open" ? "Not given" : ANSWERS[need.state]} />)}
  </Scrolled>;
}

/** What a step ran, for a person who wants to look. */
export function RanView({ calls }: { calls: readonly ConversationItem[] }) {
  const rows = ran(calls);
  return <Scrolled>
    {rows.length === 0 && <p className="pt-3 text-ui text-foreground/65">Nothing ran in this step.</p>}
    {rows.map(row => <div key={row.key} className="flex items-baseline justify-between gap-4 border-t border-foreground/8 py-2 text-ui first:border-t-0">
      <span className="min-w-0 truncate text-foreground">{row.text}</span>
      <span className={clsx("shrink-0 text-meta", row.failed ? "text-destructive" : "text-foreground/65")}>{row.failed ? "Failed" : row.note}</span>
    </div>)}
  </Scrolled>;
}
