import { useState, type ComponentProps } from "react";
import { ArrowUp, FolderGit2, Paperclip, Copy, HelpCircle, Plus, Search, SlidersHorizontal } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, type ButtonProps } from "@/components/ui/button";
import { ComposerCaretPreview, ComposerField, ComposerFrame } from "@/components/ui/composer";
import { BlockAction } from "@/components/ui/block-action";
import { Card, CardDescription, CardFooter, CardHeader, CardPanel, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText, InputGroupTextarea } from "@/components/ui/input-group";
import { Kbd } from "@/components/ui/kbd";
import { Label } from "@/components/ui/label";
import { LevelSlider } from "@/components/ui/level-slider";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import { RowButton, type RowButtonProps } from "@/components/ui/row";
import { Segmented, SegmentedRadio } from "@/components/ui/segmented";
import { Select, SelectButton, SelectField, SelectItem, SelectLabel, SelectPopup, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Toggle } from "@/components/ui/toggle";
import { ToggleGroup, ToggleGroupItem, ToggleGroupSeparator } from "@/components/ui/toggle-group";
import { Tip } from "@/components/ui/tooltip";

// A new look needs a name and an example. Record makes omissions a type error.
function examples<T extends string>(labels: Record<T, string>) {
  return Object.entries(labels) as [T, string][];
}

const DEPTHS = [
  { value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" },
  { value: "max", label: "Max" }, { value: "team", label: "Team" },
];

const actions = examples<NonNullable<ButtonProps["variant"]>>({
  default: "Main action", outline: "Alternative", secondary: "Row action", ghost: "Quiet action",
  destructive: "Confirm removal", "destructive-ghost": "Offer removal", link: "Within text",
});

/** A shortcut inside a button. The next kit tints the key from the button's own ink. */
export function ButtonShortcuts() {
  const [sent, setSent] = useState("");
  return <div className="flex flex-wrap items-center gap-3 text-ui">
    <Button onClick={() => setSent("Approved")}>Approve<Kbd>↵</Kbd></Button>
    <Button variant="outline" onClick={() => setSent("Skipped")}>Skip<Kbd>S</Kbd></Button>
    <Button variant="secondary" onClick={() => setSent("Opened")}>Open<Kbd>O</Kbd></Button>
    <Button variant="ghost" onClick={() => setSent("Cancelled")}>Cancel<Kbd>Esc</Kbd></Button>
    <Button variant="outline" size="compact" onClick={() => setSent("Searched")}>Search<Kbd>/</Kbd></Button>
    <span role="status" className="text-meta text-muted-foreground">{sent}</span>
  </div>;
}

/** Every part that can share a line, on one line. `data-together` names the
 *  height they must agree on; check-design-system.mjs measures it. */
export function Together() {
  const [range, setRange] = useState("week");
  const [view, setView] = useState<"list" | "board">("list");
  const [saved, setSaved] = useState(false);
  const ranges = [{ value: "week", label: "Weekly" }, { value: "month", label: "Monthly" }];
  return <div className="space-y-5 text-ui">
    <div data-together="control" className="flex flex-wrap items-center gap-2">
      <InputGroup className="w-48">
        <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
        <InputGroupInput aria-label="Find a workflow" placeholder="Find a workflow" />
      </InputGroup>
      <Input aria-label="Owner" placeholder="Owner" className="w-28" />
      <SelectField label="Schedule" className="w-28" value={range} onChange={setRange} options={ranges} />
      <Segmented label="Layout" value={view} onChange={setView} options={[{ value: "list", label: "List" }, { value: "board", label: "Board" }]} />
      <Tabs defaultValue="all"><TabsList aria-label="Owner filter"><TabsTab value="all">All</TabsTab><TabsTab value="mine">Mine</TabsTab></TabsList></Tabs>
      <Toggle variant="outline">Paused</Toggle>
      <Button variant="outline" size="icon" tooltip="Filters"><SlidersHorizontal aria-hidden="true" /></Button>
      <Button variant="outline">Export</Button>
      <Button><Plus aria-hidden="true" />New</Button>
    </div>
    <div data-together="control-sm" className="flex flex-wrap items-center gap-2">
      <Input size="sm" aria-label="Branch name" placeholder="Branch name" className="w-48" />
      <Select defaultValue="main">
        <SelectTrigger size="sm" aria-label="Base branch" className="w-28"><SelectValue /></SelectTrigger>
        <SelectPopup aria-label="Base branch"><SelectItem value="main">main</SelectItem><SelectItem value="dev">dev</SelectItem></SelectPopup>
      </Select>
      <Toggle size="sm" variant="outline">Draft</Toggle>
      <Button variant="outline" size="icon-compact" tooltip="Copy branch"><Copy aria-hidden="true" /></Button>
      <Button variant="outline" size="compact">Compare</Button>
      <Button size="compact">Create</Button>
      <BlockAction>Copy</BlockAction>
    </div>
    <Card className="max-w-xl">
      <CardHeader><CardTitle>New workflow</CardTitle><CardDescription>Runs on this Mac.</CardDescription></CardHeader>
      <CardPanel><div className="space-y-4">
        <div className="space-y-2"><Label htmlFor="together-name">Name</Label><Input id="together-name" placeholder="Ship the release notes" /></div>
        <div className="space-y-2"><Label htmlFor="together-steps">Steps</Label><Textarea id="together-steps" placeholder="Describe each step" rows={2} /></div>
        <div className="flex flex-wrap items-center gap-5">
          <Label><Checkbox defaultChecked />Run now</Label>
          <Label><Checkbox />Notify me</Label>
          <Badge variant={saved ? "success" : "muted"}>{saved ? "Saved" : "Draft"}</Badge>
        </div>
      </div></CardPanel>
      <CardFooter className="justify-end">
        <div className="flex gap-2">
          <Button variant="ghost" onClick={() => setSaved(false)}>Discard</Button>
          <Button onClick={() => setSaved(true)}>Save</Button>
        </div>
      </CardFooter>
    </Card>
  </div>;
}

export function Buttons() {
  const [action, setAction] = useState("");
  return <>
    <div className="divide-y divide-foreground/8 text-ui" data-examples="buttons">
      {actions.map(([variant, use]) => <div key={variant} className="grid items-center gap-2 py-3 @min-[760px]/main:grid-cols-[1fr_2fr]">
        <div className="flex flex-wrap items-baseline gap-x-2"><code>{variant}</code><span className="text-meta text-muted-foreground">{use}</span></div>
        <div className="flex flex-wrap items-center gap-3">
          {/* oxlint-disable bridge/button-standard -- iterate the exhaustive standard variants */}
          <Button variant={variant} onClick={() => setAction(variant + " · default")}>
            {variant.startsWith("destructive") ? "Delete workflow" : <><Plus aria-hidden="true" />New workflow</>}
          </Button>
          <Button variant={variant} size="compact" onClick={() => setAction(variant + " · compact")}>Edit</Button>
          <Button variant={variant} disabled>Save</Button>
          <Button variant={variant} loading>Saving</Button>
          {/* oxlint-enable bridge/button-standard */}
        </div>
      </div>)}
    </div>
    <div className="mt-3 flex flex-wrap items-center gap-2 text-ui">
      <Button variant="ghost" size="icon" tooltip="Settings" onClick={() => setAction("Settings")}><SlidersHorizontal aria-hidden="true" /></Button>
      <Button variant="outline" size="icon" tooltip="Copy" onClick={() => setAction("Copy")}><Copy aria-hidden="true" /></Button>
      <Button variant="ghost" size="icon-compact" tooltip="Help" onClick={() => setAction("Help")}><HelpCircle aria-hidden="true" /></Button>
      <span>Try an <Button variant="link" size="inline" onClick={() => setAction("Inline link")}>inline link</Button>.</span>
      <span role="status" className="text-meta text-muted-foreground">{action}</span>
    </div>
  </>;
}

const badges = examples<NonNullable<ComponentProps<typeof Badge>["variant"]>>({
  default: "Current", secondary: "Local", muted: "Draft", dashed: "Estimate", outline: "Public",
  success: "Passing", warning: "Paused", info: "Updated", error: "Failed", destructive: "Blocked",
});

export function Badges() {
  return <div className="grid grid-cols-2 gap-4 @min-[540px]/main:grid-cols-3 @min-[900px]/main:grid-cols-5">
    {badges.map(([variant, label]) => <div key={variant} className="space-y-2">
      <code className="text-meta text-muted-foreground">{variant}</code>
      {(["sm", "default", "lg"] as const).map(size => <div key={size}><Badge variant={variant} size={size}>{label}</Badge></div>)}
    </div>)}
  </div>;
}

const alerts = examples<NonNullable<ComponentProps<typeof Alert>["variant"]>>({
  default: "The next run starts at 16:00.", info: "A new version is available.",
  success: "Changes saved.", warning: "The last sync was yesterday.", error: "Connection lost.",
});

export function Alerts() {
  const [seen, mark] = useState(false);
  return <div className="grid gap-3 @min-[760px]/main:grid-cols-2">
    {alerts.map(([variant, message]) => <Alert key={variant} variant={variant}>
      <AlertTitle>{variant}</AlertTitle><AlertDescription>{message}</AlertDescription>
    </Alert>)}
    <Alert variant="info" size="sm"><AlertTitle>Compact toolbar notice</AlertTitle>
      <AlertAction><Button variant="ghost" size="compact" onClick={() => mark(!seen)}>{seen ? "Undo" : "Mark read"}</Button></AlertAction></Alert>
  </div>;
}

export function Fields() {
  const [name, setName] = useState("");
  return <div className="grid gap-5 @min-[540px]/main:grid-cols-2">
    <div className="space-y-2">
      <Label htmlFor="example-name">Workflow name</Label>
      <Input id="example-name" value={name} onChange={e => setName(e.target.value)} aria-invalid={!name.trim()} aria-describedby="name-help" />
      <p id="name-help" className="text-meta text-muted-foreground">{name.trim() ? "Ready to save." : "Enter a name to clear this error."}</p>
    </div>
    <div className="space-y-2">
      <Label htmlFor="example-search">Search</Label>
      <InputGroup>
        <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
        <InputGroupInput id="example-search" placeholder="Find a project" />
        <InputGroupAddon align="inline-end"><InputGroupText>All</InputGroupText></InputGroupAddon>
      </InputGroup>
    </div>
    <Input size="sm" mono aria-label="Workspace path" defaultValue="~/Projects/bridge" />
    <Input aria-label="Managed setting" disabled value="Managed by your team" />
    <Textarea aria-label="Description" placeholder="Describe the workflow" rows={3} />
    <InputGroup>
      <InputGroupTextarea aria-label="Instructions" placeholder="Add instructions" />
      <InputGroupAddon align="block-end"><InputGroupText>Markdown supported</InputGroupText></InputGroupAddon>
    </InputGroup>
  </div>;
}

export function Choices() {
  const [on, setOn] = useState(true);
  const [range, setRange] = useState("week");
  const [density, setDensity] = useState("normal");
  const [blur, setBlur] = useState(12);
  const [metric, setMetric] = useState<"cost" | "tokens">("cost");
  const [depth, setDepth] = useState("high");
  return <div className="space-y-5 text-ui">
    <div className="flex flex-wrap items-center gap-5">
      <Label><Checkbox defaultChecked />Auto-save</Label>
      <Label><Checkbox indeterminate />Some selected</Label>
      <Label><Checkbox disabled />Read only</Label>
      <Switch aria-label="Notify me" checked={on} onCheckedChange={setOn} />
      <Switch aria-label="Locked setting" checked={false} disabled onCheckedChange={setOn} />
    </div>
    <div className="flex max-w-80 items-center gap-3">
      <span className="shrink-0">Blur</span>
      <Slider label="Blur" value={blur} max={40} unit="px" onSlide={setBlur} />
    </div>
    <div className="flex max-w-80 items-center gap-3">
      <span className="shrink-0">Depth</span>
      <LevelSlider label="Depth" tone="claude" gated levels={DEPTHS} value={depth} onChange={setDepth} />
    </div>
    <RadioGroup aria-label="Run location" defaultValue="here">
      <div className="flex flex-wrap gap-5">
        <Label><Radio value="here" />This Mac</Label><Label><Radio value="cloud" />Cloud</Label>
        <Label><Radio value="remote" disabled />Remote</Label>
      </div>
    </RadioGroup>
    <div className="flex flex-wrap items-center gap-5">
      <SelectField label="Report interval" className="w-44" value={range} onChange={setRange}
        options={[{ value: "week", label: "Weekly", group: "Recurring" }, { value: "month", label: "Monthly", group: "Recurring" }, { value: "year", label: "Yearly", disabled: true }]} />
      <Select defaultValue="main">
        <div className="flex items-center gap-2">
          <SelectLabel>Branch</SelectLabel>
          <SelectTrigger size="sm" className="w-32"><SelectValue /></SelectTrigger>
        </div>
        <SelectPopup aria-label="Branch">
          <SelectItem value="main">main</SelectItem><SelectSeparator /><SelectItem value="dev">dev</SelectItem>
        </SelectPopup>
      </Select>
      <SelectButton disabled className="w-36">Unavailable</SelectButton>
    </div>
    <div className="flex flex-wrap items-center gap-5">
      <SegmentedRadio label="Density" value={density} onChange={setDensity} options={[{ value: "normal", label: "Normal" }, { value: "dense", label: "Dense" }]} />
      <Segmented label="Measure" value={metric} onChange={setMetric} options={[{ value: "cost", label: "Cost" }, { value: "tokens", label: "Tokens" }]} />
    </div>
  </div>;
}

export function Toggles() {
  return <div className="flex flex-wrap items-center gap-4">
    <Toggle defaultPressed>Wrap lines</Toggle>
    <Toggle variant="outline" disabled>Read only</Toggle>
    <ToggleGroup variant="outline" aria-label="Format" multiple defaultValue={["bold"]}>
      <ToggleGroupItem value="bold">Bold</ToggleGroupItem>
      <ToggleGroupSeparator />
      <ToggleGroupItem value="italic">Italic</ToggleGroupItem>
    </ToggleGroup>
    <Tip label="Switch between rich text and plain text"><Button variant="ghost">Formatting help</Button></Tip>
  </div>;
}

export function TabExamples() {
  return <div className="space-y-4 text-ui">
    {(["default", "underline"] as const).map(variant => <Tabs key={variant} defaultValue="files">
      <TabsList aria-label={variant + " tabs"} variant={variant}>
        <TabsTab value="files">Files</TabsTab><TabsTab value="changes">Changes</TabsTab>
      </TabsList>
      <TabsPanel value="files">Three files in this workspace</TabsPanel>
      <TabsPanel value="changes">Two local changes</TabsPanel>
    </Tabs>)}
    <Separator />
  </div>;
}

const tones = examples<NonNullable<RowButtonProps["tone"]>>({
  default: "Open item", muted: "Secondary action", selection: "Search result", nav: "Sidebar",
  rail: "Settings", section: "App section", tab: "Vertical tab", strip: "Tab strip", choice: "Option",
  tile: "Preview", surface: "Card", destructive: "Remove", plain: "Disclosure",
});

export function Rows() {
  const [active, setActive] = useState("nav");
  return <div className="grid gap-2 @min-[540px]/main:grid-cols-2 @min-[900px]/main:grid-cols-3">
    {tones.map(([tone, label]) => <RowButton key={tone} tone={tone} active={active === tone}
      aria-pressed={active === tone} onClick={() => setActive(tone)}>
      {label}<code className="ml-auto text-meta">{tone}</code>
    </RowButton>)}
  </div>;
}

export function Composers() {
  const [dockDraft, setDockDraft] = useState("");
  const [heroDraft, setHeroDraft] = useState("");
  return (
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
        <div className="flex flex-wrap items-center gap-6">
          <ComposerCaretPreview caret={{ style: "line", blinking: "blink", motion: "off", width: 2, color: "text" }} />
          <ComposerCaretPreview caret={{ style: "block", blinking: "smooth", motion: "off", width: 2, color: "accent" }} />
          <ComposerCaretPreview caret={{ style: "underline", blinking: "solid", motion: "off", width: 2, color: "text" }} />
        </div>
      </div>
  );
}
