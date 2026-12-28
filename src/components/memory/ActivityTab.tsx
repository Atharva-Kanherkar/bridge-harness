import { useState } from "react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { DisclosureRow } from "@/components/ui/disclosure";
import { RowButton } from "@/components/ui/row";
import { ScreenHeading } from "@/components/ui/screen";
import { SkeletonRows } from "@/components/ui/skeleton";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { MemoryRecallStats, MemoryRecord } from "../../types";
import type { Undo } from "../../useUndo";
import { MemoryInsights } from "../MemoryInsights";
import { MemorySessions } from "../MemorySessions";
import { relative } from "../UsageInsights";
import { Night } from "./Night";
import { count, day, kindPlural, runDetail, rowTitle } from "./model";
import { NoRows, RowGroup, Sections } from "./sections";
import type { useMemoryData } from "./useMemoryData";

export type ActivitySection = "use" | "nights" | "work" | "summary";

const SECTIONS = [{ items: [
  { value: "use" as const, label: "Use in chats" },
  { value: "nights" as const, label: "While you slept" },
  { value: "work" as const, label: "Work sessions" },
  { value: "summary" as const, label: "Summary" },
] }];

/** Why a memory that was on did not reach a chat. */
const LEFT_OUT: Record<string, string> = {
  unsafe_body: "Held something that looked like a secret or an instruction",
  over_budget: "Did not fit, because the chat's room was full",
  conflict_group: "Said the opposite of another memory",
  candidate_window_truncated: "Came after too many others",
};

/** Buckets run oldest first and end today. */
const bucketDay = (index: number, days: number) => day(new Date(Date.now() - (days - 1 - index) * 86_400_000).toISOString());

/** Chat starts per day. The day picked is spelled out above the bars. */
function Bars({ values, picked, onPick }: { values: readonly number[]; picked: number; onPick: (index: number) => void }) {
  const peak = Math.max(1, ...values);
  return <div className="mb-10">
    <div role="group" aria-label="Chat starts per day" className="flex h-28 gap-1">
      {values.map((value, index) => <RowButton key={index} size="bare" shape="flush" tone="plain" aria-pressed={index === picked} aria-label={`${bucketDay(index, values.length)}: ${count(value, "chat start")}`} onClick={() => onPick(index)}>
        <span className="flex h-28 w-full items-end">
          <span className={cn("min-h-0.5 w-full origin-bottom rounded-t-sm transition-colors motion-safe:animate-chart-rise", index === picked ? "bg-foreground/75" : "bg-foreground/20 in-[button:hover]:bg-foreground/40")}
            style={{ height: `${(value / peak) * 100}%`, animationDelay: `${index * 25}ms` }} />
        </span>
      </RowButton>)}
    </div>
    <div aria-hidden="true" className="mt-2 flex justify-between text-meta text-foreground/65"><span>{bucketDay(0, values.length)}</span><span>Today</span></div>
  </div>;
}

function Meter({ share }: { share: number }) {
  return <span aria-hidden="true" className="block h-1 w-full overflow-hidden rounded-full bg-foreground/10">
    <span className="block h-full origin-left rounded-full bg-foreground/60 motion-safe:animate-meter-fill" style={{ width: `${Math.round(share * 100)}%` }} />
  </span>;
}

/** A line of a table: words, a bar, a number. The columns match everywhere. */
const LINE = "grid w-full grid-cols-[minmax(0,1fr)_72px_64px] items-center gap-4 py-3 text-ui @min-[540px]/main:grid-cols-[minmax(0,1fr)_120px_72px]";

function Use({ stats, records, onOpenMemory }: { stats: MemoryRecallStats | undefined; records: readonly MemoryRecord[]; onOpenMemory: (record: MemoryRecord) => void }) {
  const [picked, setPicked] = useState<number>();
  if (!stats) return <><ScreenHeading title="Use in chats" /><SkeletonRows label="Counting chats" rows={5} density="flush" /></>;
  const days = stats.injectionsPerDay;
  const at = picked ?? days.length - 1;
  const uses = new Map(stats.perRecord.map(stat => [stat.id, stat.recalls]));
  const most = records.filter(record => (uses.get(record.id) ?? 0) > 0).sort((a, b) => uses.get(b.id)! - uses.get(a.id)!).slice(0, 6);
  const peak = most.length > 0 ? uses.get(most[0].id)! : 1;
  const unused = stats.activeRecords - stats.recalledRecords;
  return <>
    <ScreenHeading title={`Chats started with memory ${count(stats.packetsWithMemories, "time")}`}
      description={<span className="tabular-nums">In the last 14 days, out of {count(stats.packets, "start")}. {at === days.length - 1 ? "Today" : bucketDay(at, days.length)}: {days[at] ?? 0}.</span>} />
    {days.length > 0 && <Bars values={days} picked={at} onPick={setPicked} />}
    {most.length > 0 && <RowGroup title="Used most" index={1}>
      {most.map(record => <div key={record.id} className="border-b border-foreground/8"><RowButton size="bare" shape="app" tone="muted" onClick={() => onOpenMemory(record)}>
        <span className={LINE}><span className="truncate text-foreground">{rowTitle(record.body).title}</span><Meter share={uses.get(record.id)! / peak} /><span className="text-right text-meta text-foreground/65 tabular-nums">{uses.get(record.id)} times</span></span>
      </RowButton></div>)}
    </RowGroup>}
    {stats.byKind.length > 0 && <RowGroup title="By type" index={2} note={`${stats.recalledRecords} of ${stats.activeRecords} used`}>
      {stats.byKind.map(entry => <div key={entry.kind} className={cn(LINE, "border-b border-foreground/8")}>
        <span className="truncate text-foreground">{kindPlural(entry.kind)}</span><Meter share={entry.active === 0 ? 0 : entry.recalled / entry.active} /><span className="text-right text-meta text-foreground/65 tabular-nums">{entry.recalled} of {entry.active}</span>
      </div>)}
    </RowGroup>}
    {stats.exclusions.length > 0 && <RowGroup title="Left out of a chat" index={3}>
      {stats.exclusions.map(item => <div key={item.code} className="flex items-baseline justify-between gap-4 border-b border-foreground/8 py-3 text-ui">
        <span className="text-foreground">{LEFT_OUT[item.code] ?? item.code}</span><span className="shrink-0 text-meta text-foreground/65 tabular-nums">{count(item.count, "time")}</span>
      </div>)}
    </RowGroup>}
    <p className="text-meta leading-relaxed text-foreground/65">{unused > 0 && `${count(unused, "memory has", "memories have")} not been used in these 14 days. `}This counts what a chat was given. It can't tell whether it helped.</p>
  </>;
}

export function ActivityTab({ memory, undo, section, onSection, query, onOpenMemory, onError }: {
  memory: ReturnType<typeof useMemoryData>;
  undo: Undo;
  section: ActivitySection;
  onSection: (section: ActivitySection) => void;
  /** Searches the work sessions. */
  query: string;
  onOpenMemory: (record: MemoryRecord) => void;
  onError: (message: string) => void;
}) {
  const { data } = memory;
  const [starting, setStarting] = useState(false);
  const [openNight, setOpenNight] = useState<string | null>(null);
  const nights = (data.log ?? []).filter(entry => entry.source === "consolidation" && entry.runId && entry.dream);
  const runs = (data.log ?? []).filter(entry => !nights.includes(entry));

  return <Sections label="Activity sections" groups={SECTIONS} value={section} onChange={onSection}>
    {section === "use" && <Use stats={data.stats} records={data.active?.records ?? []} onOpenMemory={onOpenMemory} />}
    {section === "nights" && <>
      <ScreenHeading title="While you slept" description={<>Each night Bridge merges repeats, retires what is stale and sorts memories into topics. You can undo every change.{data.nightly === "off" && " It is off now; you can turn it on under Settings."}</>}
        action={<Button variant="outline" loading={starting} disabled={starting || data.model?.resolved == null} onClick={() => {
          setStarting(true);
          bridgeApi.startDream().catch(error => onError(friendlyError(error, "Couldn't start the clean-up."))).finally(() => setStarting(false));
        }}>Run now</Button>} />
      {data.log === undefined ? <SkeletonRows label="Loading the last nights" rows={4} density="flush" />
        : nights.length === 0 ? <NoRows>No night has run yet.</NoRows>
        : <div className="border-t border-foreground/8">{nights.map(entry => <Night key={entry.runId} entry={entry} open={openNight === entry.runId}
          onOpen={open => setOpenNight(open ? entry.runId ?? null : null)} onError={onError} />)}</div>}
      {runs.length > 0 && <div className="mt-8"><RowGroup title="Other runs">
        {runs.map((entry, index) => <DisclosureRow key={index} title={runDetail(entry)} meta={relative(entry.at)} />)}
      </RowGroup></div>}
    </>}
    {section === "work" && <MemorySessions query={query} undo={undo} onError={onError} />}
    {section === "summary" && <MemoryInsights onError={onError} />}
  </Sections>;
}
