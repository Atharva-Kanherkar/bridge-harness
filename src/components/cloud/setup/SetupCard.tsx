import { useEffect, useRef, useState } from "react";
import { AnimatePresence } from "framer-motion";
import { clsx } from "clsx";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { isOver, SETUP_ORDER, SETUP_STEPS, type SetupStep } from "../../../../shared/cloud-projects/setup-progress";
import type { SetupRun } from "../../../transcript/cloudSetup";
import { usePrefersReducedMotion } from "../../../motion";
import { useNow } from "../../../useNow";
import { ChatNeeds } from "../ChatNeeds";
import { hasNeeds, useCloudChat } from "../useCloudChat";
import { grain } from "./grain";
import { ROW, TALL_ROW, useRowMotion } from "./rowMotion";
import { SetupClock } from "./SetupClock";
import { SetupLight } from "./SetupLight";
import { SetupMark } from "./SetupMark";
import { ComputerView, NeedsView, RanView, ReadView, Scrolled, SetupWindow, TerminalView } from "./SetupWindow";
import { headline, isHeldUp, setupRows, shownStep, spell, spent, terminal, type Mark, type SetupRowView } from "./setupView";

/** How long a finished setup stays open before its steps become one line. */
const FOLD_MS = 2_600;
const SAYS: Record<Mark, string> = { idle: "not started", running: "running", paused: "waiting", needed: "needs you", done: "done", stopped: "stopped" };

/** The setup of a cloud project: how far it is, and a window on what happens right now. */
export function SetupCard({ run, sessionId, readOnly = false }: { run: SetupRun; sessionId?: string; readOnly?: boolean }) {
  const { progress, calls, left } = run;
  const over = isOver(progress);
  const ready = progress.state === "ready";
  const working = progress.state === "working" && !readOnly;
  const now = useNow(working ? 1_000 : null);
  const since = working ? Math.max(0, now - progress.at) : 0;
  const still = usePrefersReducedMotion();

  const [picked, setPicked] = useState<SetupStep | null>(null);
  const [reopened, setReopened] = useState(false);
  const [settled, setSettled] = useState(ready);
  useEffect(() => {
    if (!ready) return;
    const timer = setTimeout(() => setSettled(true), FOLD_MS);
    return () => clearTimeout(timer);
  }, [ready]);
  const closed = ready && settled && !reopened && picked === null;

  const rows = setupRows(progress, since);
  const current = shownStep(progress);
  const step = picked ?? current;
  const word = left ? null : headline(progress);
  const project = progress.repo.split("/").pop();
  const total = spell(spent(progress, since));
  const speaks = ({ step: of, mark, words }: SetupRowView) => words !== "" && (of === picked || (mark !== "done" && mark !== "idle"));

  const card = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const sweep = useRef<HTMLDivElement>(null);
  useRowMotion({ card, list, sweep }, { heights: rows.map(row => (speaks(row) ? TALL_ROW : ROW)), current: SETUP_ORDER.indexOf(step), closed, still });

  const { chat, take } = useCloudChat(sessionId, !readOnly && !over && (isHeldUp(progress) || step === "needs"));
  const window = () => {
    const own = calls[step] ?? [];
    switch (step) {
      case "computer": return <SetupWindow key={step} title="Cloud computer"><ComputerView progress={progress} /></SetupWindow>;
      case "needs": return <SetupWindow key={step} title={progress.signIn ? "Sign in" : SETUP_STEPS.needs}>
        {sessionId && !readOnly && !over && hasNeeds(chat) ? <Scrolled><ChatNeeds sessionId={sessionId} chat={chat} onChange={take} /></Scrolled> : <NeedsView needs={progress.needs} over={over} />}
      </SetupWindow>;
      default:
        if (picked && picked !== current) return <SetupWindow key={`ran-${step}`} title="What it ran"><RanView calls={own} /></SetupWindow>;
        if (step === "read") return <SetupWindow key={step} title={project ?? "Project"}><ReadView calls={own} /></SetupWindow>;
        return <SetupWindow key={step === "clean" ? step : "terminal"} title={step === "clean" ? "New computer" : "Terminal"}><TerminalView lines={terminal(step === "test" && own.length === 0 ? calls.install ?? [] : own, progress.script)} /></SetupWindow>;
    }
  };
  const desk = step === "clean" ? 1 : 0;
  const level = progress.state === "stopped" || progress.state === "failed" ? 0.5 : 0.62 + 0.07 * rows.filter(row => row.mark === "done").length;

  return <section aria-label="Cloud setup" data-own-look="" className="@container/setup w-full">
    <div ref={card} data-closed={closed || undefined} className={clsx("relative overflow-clip rounded-composer border border-foreground/14 bg-background picture:bg-background/60 transition-[height] duration-700 ease-out-bridge", closed ? "h-[436px] delay-500 @min-[600px]/setup:h-[324px]" : "h-[660px] @min-[600px]/setup:h-[388px]")}>
      {([0, 1] as const).map(which => <div key={which} {...(which !== desk ? { inert: "" } : {})} className={clsx("absolute inset-0 transition-transform duration-1000 ease-in-out", which < desk && "-translate-x-full", which > desk && "translate-x-full")}>
        <div className="absolute inset-x-0 top-0 h-[400px] max-[600px]:mask-b-from-75% @min-[600px]/setup:h-[388px]">
          <SetupLight which={which} level={level} moving={!over && !readOnly && !left} />
          <div aria-hidden="true" className="absolute inset-0" style={grain()} />
        </div>
        <div className="absolute inset-x-4 top-32 h-[240px] @min-[600px]/setup:bottom-0 @min-[600px]/setup:left-[268px] @min-[600px]/setup:right-6 @min-[600px]/setup:top-[58px] @min-[600px]/setup:h-auto">
          <AnimatePresence>{which === desk && window()}</AnimatePresence>
        </div>
      </div>)}
      <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 hidden w-[268px] bg-linear-to-r from-background/55 via-background/40 to-transparent @min-[600px]/setup:block" />

      <div className="absolute inset-x-6 top-4.5 flex h-6 items-center justify-between">
        <h3 className="min-w-0 truncate text-message leading-6 font-medium text-foreground">{ready || left ? project : `Setting up ${project}`}</h3>
        {ready && settled && !closed
          ? <Button variant="ghost" size="icon" tooltip="Show less" onClick={() => { setReopened(false); setPicked(null); }}><ChevronUp aria-hidden="true" /></Button>
          : <Dots moving={working && !word} dim={left || (over && !ready)} />}
      </div>
      <div className="absolute left-6 top-13 h-11 font-display text-4xl leading-9 font-semibold tracking-tight tabular-nums text-foreground" aria-live="polite">
        <div className={clsx("absolute left-0 top-1 whitespace-nowrap transition-[opacity,filter,transform] duration-500 ease-out-bridge", word && "translate-y-2 opacity-0 blur-sm")} aria-hidden={word !== null}><SetupClock ms={spent(progress, since)} /></div>
        {word && <p key={word} className="absolute left-0 top-1 animate-insight-rise whitespace-nowrap">{word}</p>}
      </div>
      <p className={clsx("absolute left-6 top-26 text-ui text-foreground/65 transition-opacity duration-300", closed ? "opacity-100 delay-700" : "opacity-0")} aria-hidden={!closed}>New chats start on it</p>

      <div ref={list} className={clsx("absolute inset-x-2 top-[386px] @min-[600px]/setup:left-4 @min-[600px]/setup:right-auto @min-[600px]/setup:top-[116px] @min-[600px]/setup:w-[240px]", closed && "pointer-events-none")} {...(closed ? { inert: "" } : {})}>
        <div data-setup-glow="" aria-hidden="true" className={clsx("absolute inset-x-0 top-0 rounded-control border border-foreground/7 bg-foreground/8 transition-[transform,height,opacity] duration-700 ease-out-bridge", closed && "opacity-0")} />
        {rows.map((row, at) => <StepRow key={row.step} row={row} at={at} speaks={speaks(row)} active={row.step === step} closed={closed} last={at === rows.length - 1}
          onPick={() => setPicked(picked === row.step || row.step === current ? null : row.step)} />)}
      </div>
      {closed && <div className="absolute inset-x-2 top-[386px] h-[38px] animate-insight-rise @min-[600px]/setup:left-4 @min-[600px]/setup:right-auto @min-[600px]/setup:top-[270px] @min-[600px]/setup:w-[240px]" style={{ animationDelay: still ? undefined : "800ms" }}><RowButton size="bare" tone="section" aria-label={`Show the steps, ${total.number} ${total.unit} in all`} onClick={() => setReopened(true)} className="h-full">
        <span className="flex w-full items-center justify-between pl-35 pr-2 font-medium text-foreground">{total.number} {total.unit}<ChevronDown size={16} aria-hidden="true" className="text-foreground/65" /></span>
      </RowButton></div>}
      <div ref={sweep} aria-hidden="true" className="pointer-events-none absolute left-0 top-[310px] h-[76px] w-full border-b border-ring bg-linear-to-b from-transparent to-ring/14 opacity-0 mask-x-from-85% @min-[600px]/setup:top-10 @min-[600px]/setup:w-[268px]" />
    </div>
  </section>;
}

function StepRow({ row: { step, mark, words, note }, at, speaks, active, closed, last, onPick }: { row: SetupRowView; at: number; speaks: boolean; active: boolean; closed: boolean; last: boolean; onPick: () => void }) {
  const begun = mark !== "idle";
  const label = SETUP_STEPS[step];
  return <div data-setup-step={step} className={clsx("group/step absolute inset-x-0 top-0 h-[38px]", !closed && "transition-transform duration-700 ease-out-bridge")}><RowButton size="bare" tone="section" active={active} disabled={!begun} onClick={onPick} aria-label={[label, SAYS[mark], note || words].filter(Boolean).join(", ")} className="h-full overflow-visible">
    <span className="absolute left-2 top-2 h-[22px] w-[43px]">
      <span className={clsx("absolute left-0 top-0 h-[22px] w-8 overflow-hidden rounded-full bg-foreground/13", begun && "setup-pill-cut", !last && "group-data-[gone]/step:mask-none")}>
        <span className={clsx("absolute inset-0 origin-left transition-transform duration-700 ease-out-bridge", begun ? "scale-x-100" : "scale-x-0")} style={{ backgroundImage: fill(at) }} />
      </span>
      <span className={clsx("absolute right-0 top-0 size-[22px] rounded-full transition-[scale,background-color] duration-300 ease-spring", begun ? "scale-100" : "scale-0", !last && "group-data-[gone]/step:scale-0",
        mark === "done" ? "bg-success/22" : mark === "stopped" ? "bg-destructive/24" : "bg-foreground/14", mark === "needed" && "animate-setup-nudge")}><SetupMark mark={mark} /></span>
    </span>
    <span className="absolute inset-x-0 top-2 flex items-baseline gap-2 pl-15.75 pr-2.5 leading-5.5 transition-opacity duration-150 group-data-[gone]/step:opacity-0">
      <span className={clsx("min-w-0 flex-1 truncate font-medium", begun ? "text-foreground" : "text-foreground/80")}>{label}</span>
      <span className="shrink-0 text-meta tabular-nums text-foreground/65">{note}</span>
    </span>
    {speaks && <span key={words} className="absolute left-[63px] right-2 top-[29px] animate-insight-rise truncate text-meta leading-4.5 text-foreground/65 group-data-[gone]/step:hidden">{words}</span>}
  </RowButton></div>;
}

/** Brighter with each step, from the color of the theme. */
function fill(at: number): string {
  const tone = (share: number) => `color-mix(in srgb, var(--color-ring) ${share}%, var(--color-background))`;
  return `linear-gradient(120deg, ${tone(16 + at * 10)}, ${tone(38 + at * 12)})`;
}

const WAVE = [0, 1, 2, 1, 2, 3, 2, 3, 4];
function Dots({ moving, dim }: { moving: boolean; dim: boolean }) {
  return <span aria-hidden="true" className={clsx("grid shrink-0 grid-cols-3 gap-0.75", dim && "opacity-35")}>
    {WAVE.map((delay, at) => <span key={at} className={clsx("size-[3px] rounded-full bg-foreground/90", moving && "animate-setup-wave")} style={{ animationDelay: `${delay * 130}ms` }} />)}
  </span>;
}
