/* oxlint-disable bridge/button-standard -- the table below walks every variant by name */
import { useState, type ReactNode } from "react";
import { ArrowUp, Bell, CircleCheck, Copy, Download, Filter, FolderGit2, Grid2X2, Inbox, Paperclip, Pause, Pencil, Play, Plus, Rocket, SlidersHorizontal, Trash2, TriangleAlert, Waypoints } from "lucide-react";
import { useThemePreference } from "../theme";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { AppPage, Count, MetaLine, SectionHeading } from "@/components/ui/app-page";
import { AppTabs } from "@/components/ui/app-tabs";
import { AppToolbar, ToolbarSeparator } from "@/components/ui/app-toolbar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ComposerField, ComposerFrame } from "@/components/ui/composer";
import { DataGrid, DataGridCell, DataGridChevron, DataGridHead, DataGridLabel, DataGridOpen, DataGridRow } from "@/components/ui/data-grid";
import { FilterMenu } from "@/components/ui/filter-menu";
import { Input } from "@/components/ui/input";
import { ListRow } from "@/components/ui/list-row";
import { MoreMenu } from "@/components/ui/more-menu";
import { PaneState } from "@/components/ui/pane";
import { Pin, PinOff, Pinned } from "../components/pinIcons";
import { ScreenHeading } from "@/components/ui/screen";
import { SearchReveal } from "@/components/ui/search-reveal";
import { Segmented } from "@/components/ui/segmented";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { TooltipProvider } from "@/components/ui/tooltip";

/**
 * The design system, drawn by the components that ship (docs/design/design-system.md).
 * `bun run dev`, then open http://127.0.0.1:1420/?preview=design-system
 *
 * It is the one place to look at every part side by side, in both themes,
 * before and after changing a primitive. Nothing here has a look of its own.
 */
export function DesignSystemPreview() {
  const { resolved, setPreference } = useThemePreference();
  const dark = resolved === "dark";
  const [tab, setTab] = useState<"parts" | "page" | "states">("parts");
  const [query, setQuery] = useState("");
  return <TooltipProvider><div className="@container/main h-dvh bg-background text-foreground">
    <AppPage lead="tabs" toolbar={<AppToolbar icon={Grid2X2} name="Design system">
      <SearchReveal label="Search parts" value={query} onChange={setQuery} />
      <Button variant="outline" onClick={() => setPreference(dark ? "light" : "dark")}>{dark ? "Light" : "Dark"}</Button>
      <ToolbarSeparator />
      <Button><Plus aria-hidden="true" />New workflow</Button>
      <MoreMenu label="More for the design system" actions={[{ label: "Export", icon: Download, onSelect: noop }, { label: "Delete", icon: Trash2, destructive: true, onSelect: noop }]} />
    </AppToolbar>}>
      <AppTabs label="Design system" value={tab} onChange={setTab} tabs={[{ value: "parts", label: "Parts" }, { value: "page", label: "A page" }, { value: "states", label: "States" }]} />
      <div className="mt-8 space-y-12">{tab === "parts" ? <Parts /> : tab === "page" ? <Page /> : <States />}</div>
    </AppPage>
  </div></TooltipProvider>;
}

const noop = () => {};
const VARIANTS = [
  ["default", "The screen's one main action"],
  ["outline", "A real alternative, or a menu that picks a value"],
  ["secondary", "Belongs to the row or field it sits in"],
  ["ghost", "Everything else"],
  ["destructive", "Confirms what cannot be undone"],
  ["destructive-ghost", "Offers it"],
  ["link", "Acts inside a sentence"],
] as const;

function Part({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return <section><SectionHeading title={title} description={description} className="mb-4" />{children}</section>;
}

function Parts() {
  const [range, setRange] = useState<"7" | "30">("30");
  const [metric, setMetric] = useState<"cost" | "tokens">("cost");
  const [on, setOn] = useState(true);
  const [dockDraft, setDockDraft] = useState("");
  const [heroDraft, setHeroDraft] = useState("");
  return <>
    <Part title="Buttons" description="29px tall, 4px corners, a 13px medium label, a 14px icon. Seven looks.">
      <DataGrid label="Button variants" columns="grid-cols-[auto_auto_auto_auto_auto_minmax(0,1fr)]">
        <DataGridHead>{["Variant", "Default", "Compact", "Disabled", "In flight", "Use it for"].map(label => <DataGridLabel key={label}>{label}</DataGridLabel>)}</DataGridHead>
        {VARIANTS.map(([variant, use]) => <DataGridRow key={variant}>
          <DataGridCell ink="title">{variant}</DataGridCell>
          <DataGridCell><Button variant={variant}><Plus aria-hidden="true" />New workflow</Button></DataGridCell>
          <DataGridCell><Button variant={variant} size="compact">Edit</Button></DataGridCell>
          <DataGridCell><Button variant={variant} disabled>Save</Button></DataGridCell>
          <DataGridCell><Button variant={variant} loading>Saving</Button></DataGridCell>
          <DataGridCell>{use}</DataGridCell>
        </DataGridRow>)}
      </DataGrid>
      <div className="mt-5 flex flex-wrap items-center gap-1.5">
        <Button variant="ghost" size="icon" tooltip="Settings"><SlidersHorizontal aria-hidden="true" /></Button>
        <Button variant="outline" size="icon" tooltip="Copy"><Copy aria-hidden="true" /></Button>
        <Button variant="ghost" size="icon-compact" tooltip="Rename"><Pencil aria-hidden="true" /></Button>
        <span className="ml-3 text-ui text-foreground/70">Icon-only: <code className="font-mono text-meta">icon</code> is 32 by 29, <code className="font-mono text-meta">icon-compact</code> is 24 square. Both need a name.</span>
      </div>
    </Part>
    <Part title="Pins" description="Outline for the action, solid for the saved state, slash to unpin.">
      <div className="flex items-center gap-4">
        <Button variant="ghost"><Pin aria-hidden="true" />Pin</Button>
        <MetaLine><Pinned aria-hidden="true" />Pinned</MetaLine>
        <Button variant="ghost"><PinOff aria-hidden="true" />Unpin</Button>
      </div>
    </Part>
    <Part title="Choices" description="A filter opens a menu. Two to four visible choices sit in one track. On or off is a switch.">
      <div className="flex flex-wrap items-center gap-3">
        <FilterMenu label="Date range" icon={Filter} value={range} onChange={setRange} options={[{ value: "7", label: "Last 7 days" }, { value: "30", label: "Last 30 days" }]} />
        <Segmented label="Measure" value={metric} onChange={setMetric} options={[{ value: "cost", label: "Cost" }, { value: "tokens", label: "Tokens" }]} />
        <Switch aria-label="Notify me" checked={on} onCheckedChange={setOn} />
        <Input aria-label="Name" placeholder="Name this workflow" className="w-56" />
      </div>
    </Part>
    <Part title="Labels" description="A badge states one fact. Colour only when the fact is good, wrong or waiting.">
      <div className="flex flex-wrap items-center gap-2"><Badge variant="muted">Draft</Badge><Badge variant="secondary">Codex</Badge><Badge variant="success">Passing</Badge><Badge variant="warning">Paused</Badge><Badge variant="error">Failed</Badge></div>
    </Part>
    <Part title="Type" description="Four sizes carry every screen. Ink says the rest.">
      <div className="space-y-3">
        <h1 className="font-display text-title font-semibold tracking-tight">Page title</h1>
        <h2 className="text-body font-semibold">Section<Count>12</Count></h2>
        <p className="text-ui text-foreground/70">Body text and row titles</p>
        <p className="text-meta text-foreground/65">Facts, labels and captions</p>
      </div>
    </Part>
    <Part title="Composer" description="8px frame, 4px controls, 13px placeholder and 15px typed text. Dock and hero share the same primitive.">
      <div className="space-y-6">
        <ComposerFrame
          layout="dock"
          flush
          onSubmit={event => event.preventDefault()}
          footer={<div className="flex items-center gap-1 text-meta text-muted-foreground">
            <Button variant="ghost" size="compact"><FolderGit2 aria-hidden="true" />bridge-harness</Button>
            <span className="ml-auto text-caption">↵ Send</span>
          </div>}
        >
          <ComposerField
            layout="dock"
            value={dockDraft}
            onChange={event => setDockDraft(event.target.value)}
            placeholder="Message Bridge…"
            aria-label="Dock composer preview"
          />
          <div className="flex min-h-8 items-center justify-between gap-2">
            <Button variant="ghost" size="compact">Claude · Opus</Button>
            <div className="flex items-center gap-1">
              <Button variant="ghost" size="icon" tooltip="Attach images"><Paperclip aria-hidden="true" /></Button>
              <Button type="submit" variant={dockDraft.trim() ? "default" : "secondary"} size="icon" aria-label="Send"><ArrowUp aria-hidden="true" /></Button>
            </div>
          </div>
        </ComposerFrame>
        <ComposerFrame
          layout="hero"
          flush
          className="mx-0"
          onSubmit={event => event.preventDefault()}
        >
          <ComposerField
            layout="hero"
            value={heroDraft}
            onChange={event => setHeroDraft(event.target.value)}
            placeholder="Ask Bridge anything, or type / for commands"
            aria-label="Hero composer preview"
          />
          <div className="flex min-h-8 items-center justify-between gap-2">
            <Button variant="ghost" size="compact">Claude · Opus</Button>
            <Button type="submit" variant={heroDraft.trim() ? "default" : "secondary"} size="icon" aria-label="Send"><ArrowUp aria-hidden="true" /></Button>
          </div>
        </ComposerFrame>
      </div>
    </Part>
  </>;
}

const JOBS = [
  { icon: Rocket, title: "Ship the release notes", detail: "Codex · every Friday at 16:00 · next in 2 days", state: <Badge variant="muted">Scheduled</Badge> },
  { icon: Bell, title: "Answer new issues", detail: "Claude · when an issue opens · last ran 4 hours ago", state: <Badge variant="warning">Paused</Badge> },
  { icon: FolderGit2, title: "Nightly dependency check", detail: "Codex · every night at 02:00 · failed 6 hours ago", danger: true, state: null },
];

function Page() {
  return <>
    <section>
      <ScreenHeading title="Workflows" description="Jobs your agents run on a schedule or when something happens." action={<><Button variant="outline"><Play aria-hidden="true" />Run now</Button><MoreMenu label="More for workflows" actions={[{ label: "Pause all", icon: Pause, onSelect: noop }]} /></>} />
      <MetaLine spread className="mb-2"><span className="flex items-center gap-1.5"><Waypoints aria-hidden="true" />3 workflows</span><span className="flex items-center gap-1.5"><CircleCheck aria-hidden="true" />41 runs this week</span></MetaLine>
      {JOBS.map(job => <ListRow key={job.title} icon={job.icon} title={job.title} badge={job.state} description={job.detail} tone={job.danger ? "danger" : "default"} onOpen={noop} />)}
    </section>
    <section>
      <SectionHeading title="Runs" count={2} className="mb-3" />
      <DataGrid label="Runs" columns="grid-cols-[minmax(0,2fr)_minmax(0,1fr)_auto_auto]">
        <DataGridHead><DataGridLabel>Workflow</DataGridLabel><DataGridLabel>Status</DataGridLabel><DataGridLabel end>Cost</DataGridLabel><DataGridLabel srOnly>Open</DataGridLabel></DataGridHead>
        {[["Ship the release notes", "Completed", "$0.42"], ["Nightly dependency check", "Failed", "$0.08"]].map(([name, status, cost]) => <DataGridRow key={name}>
          <DataGridCell><DataGridOpen onOpen={noop}>{name}</DataGridOpen></DataGridCell>
          <DataGridCell ink={status === "Failed" ? "danger" : "default"}>{status}</DataGridCell>
          <DataGridCell end gutter>{cost}</DataGridCell>
          <DataGridChevron />
        </DataGridRow>)}
      </DataGrid>
    </section>
  </>;
}

function States() {
  return <>
    <Part title="Waiting on you" description="An outlined row, with the one thing to do at its end.">
      <ListRow rule="box" icon={Waypoints} title="Ship the release notes" description="Waiting 12 minutes for approval" end={<Button variant="outline">Review run</Button>} />
    </Part>
    <Part title="Notice" description="A row of its own under the toolbar, never over an action.">
      <Alert variant="warning"><TriangleAlert aria-hidden="true" /><AlertTitle>GitHub is not answering</AlertTitle><AlertDescription>Bridge shows what it read 12 minutes ago.</AlertDescription></Alert>
    </Part>
    <Part title="Empty" description="What this is, why it is empty, the way out.">
      <PaneState plain icon={Inbox} title="No workflows yet" action={<Button variant="outline">Browse examples</Button>}>A workflow runs an agent on a schedule, or when something happens in a repository.</PaneState>
    </Part>
    <Part title="Failed" description="The same block, announced, with the mark in red.">
      <PaneState plain role="alert" icon={TriangleAlert} title="Could not load your workflows" action={<Button variant="outline">Try again</Button>}>Bridge could not reach its own service.</PaneState>
    </Part>
    <Part title="Loading" description="Placeholders in the shape of what is coming. Never a spinner.">
      <SkeletonRows label="Loading workflows" rows={3} lead="icon" trailing />
    </Part>
  </>;
}
