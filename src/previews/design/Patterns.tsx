import { useState } from "react";
import { isMacPlatform, MAC_GLYPHS, modKey } from "@/lib/platform";
import { Filter, Inbox, TriangleAlert, Waypoints } from "lucide-react";
import { TransientAlert } from "@/components/TransientAlert";
import { Pin, PinOff, Pinned } from "@/components/pinIcons";
import { BlockAction } from "@/components/ui/block-action";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardDescription, CardFooter, CardHeader, CardPanel, CardTitle,
  CardFrame, CardFrameAction, CardFrameDescription, CardFrameFooter, CardFrameHeader, CardFrameTitle } from "@/components/ui/card";
import { DataCell } from "@/components/ui/data-cell";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { DisclosureRow } from "@/components/ui/disclosure";
import { FilterMenu } from "@/components/ui/filter-menu";
import { ImagePreview } from "@/components/ui/image-preview";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { ListRow } from "@/components/ui/list-row";
import { MenuDetail, MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { MoreMenu } from "@/components/ui/more-menu";
import { PaneState } from "@/components/ui/pane";
import { Popover, PopoverClose, PopoverDescription, PopoverPopup, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SectionRail } from "@/components/ui/section-rail";
import { SkeletonCards, SkeletonDot, SkeletonPanel, SkeletonRegion, SkeletonRows, SkeletonText } from "@/components/ui/skeleton";
import { SwitchTrack } from "@/components/ui/switch";
import { ResultBar, UndoBar, type UndoNotice } from "@/components/ui/undo-bar";

export function Menus() {
  const [range, setRange] = useState<"7" | "30">("30");
  const [pinned, pin] = useState(false);
  const [details, show] = useState(true);
  const menu = useMenuPanel<HTMLButtonElement>({ width: 220, height: 96 });
  const link = useMenuPanel<HTMLButtonElement>({ width: 240, height: 96 });
  return <div className="flex flex-wrap items-center gap-3">
    <FilterMenu label="Date range" icon={Filter} value={range} onChange={setRange}
      options={[{ value: "7", label: "Last 7 days" }, { value: "30", label: "Last 30 days" }]} />
    <Button ref={menu.triggerRef} variant="outline" aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle}>View options</Button>
    <MenuPanel controller={menu} label="View options">
      <MenuItem label="Show details" role="menuitemcheckbox" checked={details} trailing={<SwitchTrack checked={details} />} onClick={() => show(!details)} />
      <MenuSeparator />
      <MenuItem label="Reset" onClick={() => { show(true); menu.close(); menu.restoreFocus(); }} />
    </MenuPanel>
    <MoreMenu label="More actions" actions={[
      { label: pinned ? "Unpin" : "Pin", icon: pinned ? PinOff : Pin, onSelect: () => pin(!pinned) },
      { label: "Remove", destructive: true, disabled: true, onSelect: () => {} },
    ]} />
    <Button variant="link" size="inline" aria-haspopup="menu" aria-expanded={link.open} onClick={event => link.openBeside(event.currentTarget)}>example.com/docs</Button>
    <MenuPanel controller={link} label="Open https://example.com/docs">
      <MenuDetail>https://example.com/docs</MenuDetail>
      <MenuSeparator />
      <MenuItem label="Open in browser" onClick={link.close} />
    </MenuPanel>
    {pinned && <span className="flex items-center gap-1 text-meta"><Pinned aria-hidden="true" />Pinned</span>}
    {details && <KbdGroup aria-label={modKey("K")}><Kbd>{isMacPlatform() ? MAC_GLYPHS.meta : "Ctrl"}</Kbd><Kbd>K</Kbd></KbdGroup>}
  </div>;
}

const PICTURE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="slategray"/><circle cx="320" cy="200" r="90" fill="lightgray"/></svg>')}`;

const NOTES = ["Ship the release notes every Friday, before anyone asks where they are and before the announcement goes out.", "Check the numbers twice."];

export function Folds() {
  const [section, setSection] = useState<"all" | "done">("all");
  const [open, setOpen] = useState<number | null>(0);
  const [removed, setRemoved] = useState<number>();
  const [notice, setNotice] = useState<UndoNotice>();
  // Rows and sections reach 12px past their text, into a screen's own margin.
  return <div className="grid grid-cols-[minmax(0,1fr)] gap-x-12 px-3 @min-[760px]/main:grid-cols-[208px_minmax(0,1fr)]">
    <SectionRail label="Note sections" value={section} onChange={setSection}
      groups={[{ items: [{ value: "all", label: "All notes", count: 2 }] }, { label: "Older", items: [{ value: "done", label: "Done" }] }]} />
    <div>
      {section === "done" ? <p className="py-3 text-ui">Nothing here yet.</p> : NOTES.map((note, index) => index !== removed && <DisclosureRow key={note} title={note} meta="From a chat"
        open={open === index} onToggle={() => setOpen(open === index ? null : index)}
        end={<Button variant="ghost" size="compact" onClick={() => { setRemoved(index); setNotice({ key: Date.now(), message: "Note removed", seconds: 5 }); }}>Remove</Button>}>
        <p className="pb-4 text-ui">Added on Monday.</p>
      </DisclosureRow>)}
    </div>
    <UndoBar notice={notice} onUndo={() => { setRemoved(undefined); setNotice(undefined); }} />
  </div>;
}

export function Overlays() {
  const [notice, setNotice] = useState(false);
  return <div className="flex flex-wrap gap-3">
    <Dialog>
      <DialogTrigger render={<Button variant="outline" />}>Open dialog</DialogTrigger>
      <DialogPopup>
        <DialogHeader><DialogTitle>Pause workflow?</DialogTitle>
          <DialogDescription>The schedule will stay paused until you resume it.</DialogDescription>
        </DialogHeader>
        <DialogPanel>Ship the release notes · Fridays at 16:00</DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
          <DialogClose render={<Button onClick={() => setNotice(true)} />}>Pause</DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
    <Popover>
      <PopoverTrigger render={<Button variant="outline" />}>Open popover</PopoverTrigger>
      <PopoverPopup>
        <PopoverTitle>Next run</PopoverTitle>
        <PopoverDescription>Friday at 16:00</PopoverDescription>
        <PopoverClose render={<Button variant="outline" size="compact" className="mt-3" />}>Done</PopoverClose>
      </PopoverPopup>
    </Popover>
    <ImagePreview src={PICTURE} alt="sample picture" className="size-8" />
    <Button variant="outline" onClick={() => setNotice(true)}>Show notification</Button>
    {notice && <TransientAlert title="Workflow paused" message="Scheduled runs are on hold." variant="success" onDismiss={() => setNotice(false)} />}
  </div>;
}

export function Blocks() {
  const [selected, select] = useState(2);
  const [expanded, expand] = useState(false);
  const [framed, frame] = useState(false);
  const card = <Card>
    <CardHeader>
      <CardTitle>Weekly activity</CardTitle>
      <CardDescription>Choose a day to inspect its runs.</CardDescription>
      <CardAction><Button variant="ghost" size="compact" aria-pressed={framed} onClick={() => frame(!framed)}>Frame</Button></CardAction>
    </CardHeader>
    <CardPanel>
      <div className="grid grid-cols-7 gap-1 text-ui">
        {["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"].map((day, i) => <DataCell key={day} filled={i < 5} size="compact" aria-pressed={selected === i} onClick={() => select(i)}>{day}</DataCell>)}
      </div>

      {expanded && <div className="mt-2 h-24">
        <ScrollArea scrollFade>
          {selected < 5 ? Array.from({ length: 8 }, (_, i) => <p className="py-1 font-mono text-meta" key={i}>{10 + i}:00 · Completed</p>) : <p className="text-ui">No jobs scheduled.</p>}
        </ScrollArea>
      </div>}
    </CardPanel>
    <CardFooter>
      <span className="mr-auto text-meta">{selected < 5 ? "8 runs" : "No runs"}</span>
      <BlockAction aria-expanded={expanded} onClick={() => expand(!expanded)}>{expanded ? "Collapse" : "Expand"}</BlockAction>
    </CardFooter>
  </Card>;
  return framed ? <CardFrame>
    <CardFrameHeader>
      <CardFrameTitle>Activity</CardFrameTitle>
      <CardFrameDescription>Local runs</CardFrameDescription>
      <CardFrameAction><Button variant="ghost" size="compact" onClick={() => select(0)}>Monday</Button></CardFrameAction>
    </CardFrameHeader>
    {card}
    <CardFrameFooter>Times are local.</CardFrameFooter>
  </CardFrame> : card;
}

export function Waiting() {
  const [approved, approve] = useState(false);
  const [told, setTold] = useState(false);
  return <div className="space-y-4">
    <ListRow rule="box" icon={Waypoints} title="Ship the release notes" description={approved ? "Approved" : "Waiting for approval"}
      end={<Button variant="outline" onClick={() => { approve(!approved); setTold(!approved); }}>{approved ? "Undo" : "Approve"}</Button>} />
    {told && <ResultBar message="The release notes were approved." onDismiss={() => setTold(false)} />}
  </div>;
}

export function PaneExamples() {
  const [retry, setRetry] = useState(false);
  return <div className="grid @min-[760px]/main:grid-cols-2">
    <PaneState plain icon={Inbox} title="No workflows yet">Add a workflow to schedule a recurring task.</PaneState>
    <PaneState plain role="alert" icon={TriangleAlert} title="Could not load workflows"
      action={<Button variant="outline" onClick={() => setRetry(true)}>Try again</Button>}>
      {retry ? "Still offline. Check your connection." : "Bridge could not reach the service."}
    </PaneState>
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon"><Inbox aria-hidden="true" /></EmptyMedia>
        <EmptyTitle>No matches</EmptyTitle>
        <EmptyDescription>Try a shorter search.</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>Searching this workspace only</EmptyContent>
    </Empty>
  </div>;
}

export function Loading() {
  return <div className="grid items-start gap-6 @min-[760px]/main:grid-cols-2">
    <SkeletonRows label="Loading workflows" rows={3} lead="icon" trailing />
    <SkeletonCards label="Loading projects" count={2} />
    <SkeletonPanel label="Loading panel" rows={2} />
    <div className="space-y-5">
      <SkeletonRegion label="Loading note"><SkeletonText /></SkeletonRegion>
      <SkeletonDot label="Connecting" />
    </div>
  </div>;
}
