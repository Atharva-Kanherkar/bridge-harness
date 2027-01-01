import { useLayoutEffect, useRef, useState } from "react";
import { Grid2X2, Search } from "lucide-react";
import { applyTheme, readThemePreference, resolveTheme } from "../theme";
import { AppPage, SectionHeading } from "@/components/ui/app-page";
import { AppTabs } from "@/components/ui/app-tabs";
import { AppToolbar, ToolbarSeparator } from "@/components/ui/app-toolbar";
import { Button } from "@/components/ui/button";
import { WindowKit, type Kit } from "@/components/ui/kit";
import { PaneState } from "@/components/ui/pane";
import { SearchReveal } from "@/components/ui/search-reveal";
import { Segmented } from "@/components/ui/segmented";
import { Palette, Typography, Geometry, Corners, Motion } from "./design/Foundations";
import { Buttons, ButtonShortcuts, Together, Composers, Badges, Alerts, Fields, Choices, Rows, Toggles, TabExamples } from "./design/Controls";
import { Blocks, Folds, Menus, Overlays, Waiting, PaneExamples, Loading } from "./design/Patterns";
import { Chat, Editor, Settings, Workflows } from "./design/Screens";

const layers = ["Foundations", "Components", "Patterns", "Screens"] as const;
type Layer = typeof layers[number];
const tabs = layers.map(value => ({ value, label: value }));

type Example = {
  title: string;
  description: string;
  terms: string;
  draw: () => React.ReactElement;
};

const gallery: Record<Layer, Example[]> = {
  Foundations: [
    { title: "Surfaces and ink", description: "Switch themes to see each semantic color in context.", terms: "palette tokens color elevation background status focus", draw: Palette },
    { title: "Typography", description: "Geist for controls, Geist Mono for code and Source Serif for notes.", terms: "type font text title", draw: Typography },
    { title: "Spacing and corners", description: "Use the spacing scale and choose corners by role.", terms: "radius shadow elevation", draw: Geometry },
    { title: "Motion", description: "Replay an entrance or enable reduced motion in system settings.", terms: "animation transition", draw: Motion },
  ],
  Components: [
    { title: "Buttons", description: "Default, compact, disabled and busy. Use one primary action per toolbar.", terms: "icon link destructive ghost outline secondary inline", draw: Buttons },
    { title: "Fields", description: "Label inputs and keep validation beside the field.", terms: "Input InputGroup Label Textarea validation", draw: Fields },
    { title: "Composer", description: "Dock and hero use the same frame and field.", terms: "ComposerFrame ComposerField dock hero", draw: Composers },
    { title: "Choices", description: "Use a radio group for one choice and checkboxes for independent choices.", terms: "Checkbox Switch Slider RadioGroup SelectField Segmented", draw: Choices },
    { title: "Rows", description: "Select a row to compare the active and resting states.", terms: "RowButton navigation card rail selection", draw: Rows },
    { title: "Toggles", description: "A pressed control keeps its state until pressed again.", terms: "ToggleGroup Tip Tooltip", draw: Toggles },
    { title: "Tabs", description: "Switch between related panels without leaving the current view.", terms: "TabsList Separator underline", draw: TabExamples },
    { title: "Badges", description: "Small, standard and large labels for a single fact.", terms: "status dashed muted outline info error", draw: Badges },
    { title: "Alerts", description: "Reserve a row for a notice so actions stay reachable.", terms: "notice feedback warning error success info", draw: Alerts },
  ],
  Patterns: [
    { title: "Menus and shortcuts", description: "Try the filter, view options and pin action. Escape returns to the trigger.", terms: "FilterMenu MoreMenu MenuPanel Kbd SwitchTrack", draw: Menus },
    { title: "Overlays", description: "Use a dialog for a decision and a popover for extra context.", terms: "Dialog Popover ImagePreview notification toast TransientAlert", draw: Overlays },
    { title: "Rows that open", description: "Open a row, pick another section, then remove one and take it back.", terms: "DisclosureRow DisclosureChevron Reveal SectionRail UndoBar accordion", draw: Folds },
    { title: "Activity card", description: "Expand the run history to scroll within the card.", terms: "Card DataCell BlockAction ScrollArea calendar", draw: Blocks },
    { title: "Waiting for approval", description: "Keep the request and its action together, then say what happened.", terms: "ListRow ResultBar review", draw: Waiting },
    { title: "Empty and failed panes", description: "Explain what happened and offer a way forward.", terms: "Empty PaneState error retry", draw: PaneExamples },
    { title: "Loading", description: "Match the first load to the shape of the incoming content.", terms: "SkeletonRows SkeletonCards SkeletonPanel SkeletonText SkeletonDot", draw: Loading },
  ],
  Screens: [
    { title: "Workflows", description: "A fixed toolbar above a selectable list and a table.", terms: "AppScreen AppPage AppToolbar AppTabs SearchReveal ScreenHeading ListRow DataGrid", draw: Workflows },
    { title: "Settings", description: "Change the switch to reveal Save and Discard.", terms: "SettingsGroup SettingsRow SaveBar preferences", draw: Settings },
    { title: "Chat and sidebar", description: "Choose a conversation or send a local sample. No agent is contacted.", terms: "AgentConversation ComposerPill transcript navigation", draw: Chat },
    { title: "Code editor", description: "Edit a local sample with the same syntax colors as the workspace.", terms: "CodeEditor syntax highlighting", draw: Editor },
  ],
};

const additions: Partial<Record<Layer, Example[]>> = {
  Foundations: [{ title: "Corners by role", description: "Corners grow with the size of the surface. A row inside a menu takes the menu's corner less its padding.", terms: "radius nesting concentric scale", draw: Corners }],
  Components: [
    { title: "Used together", description: "Parts on one line share a height, a corner, a text size and a border.", terms: "consistency toolbar form alignment", draw: Together },
    { title: "Shortcuts in buttons", description: "The key takes the button's own ink and sits as close to the end as it does to the top.", terms: "Kbd keyboard hint", draw: ButtonShortcuts },
  ],
};

const normalize = (text: string) => text.toLowerCase().replace(/[\s-]/g, "");

const kits: readonly { value: Kit; label: string }[] = [{ value: "current", label: "Current" }, { value: "next", label: "Next" }];

/** `kit="next"` opens the proposed parts, with a switch back to the shipped ones to compare. */
export function DesignSystemPreview({ kit: opened = "current" }: { kit?: Kit }) {
  const [kit, setKit] = useState(opened);
  const [layer, select] = useState<Layer>("Components");
  const [query, search] = useState("");
  const [theme, setTheme] = useState(() => resolveTheme(readThemePreference()));
  const scroll = useRef<HTMLDivElement>(null);
  // Preview locally. Changing the gallery shouldn't change another Bridge window.
  useLayoutEffect(() => { applyTheme(theme); }, [theme]);
  useLayoutEffect(() => { if (scroll.current) scroll.current.scrollTop = 0; }, [layer, query]);

  const term = normalize(query);
  const examples = (group: Layer) => {
    const added = opened === "next" ? additions[group] : undefined;
    return added ? [...added, ...gallery[group]] : gallery[group];
  };
  const results = term ? layers.flatMap(group => examples(group).filter(example =>
    [group, example.title, example.description, example.terms].some(text => normalize(text).includes(term)))) : examples(layer);

  return <WindowKit kit={kit}><div className="@container/main h-dvh bg-background text-foreground">
    <AppPage lead="tabs" scrollRef={scroll} toolbar={<AppToolbar icon={Grid2X2} name="Design system">
      {opened === "next" && <Segmented label="Version" value={kit} options={kits} onChange={setKit} />}
      <SearchReveal label="Search examples" value={query} onChange={search} />
      <ToolbarSeparator />
      <Button variant="outline" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>{theme === "dark" ? "Light" : "Dark"}</Button>
    </AppToolbar>}>
      {term ? <SectionHeading title="Search results" count={results.length} action={<Button variant="ghost" onClick={() => search("")}>Clear</Button>} />
        : <AppTabs label="Design system" tabs={tabs} value={layer} onChange={select} />}
      <main className="divide-y divide-foreground/8">
        {results.map(({ title, description, draw: Draw }) => <section key={title} data-example={title} className="py-7">
          <SectionHeading title={title} id={normalize(title)} description={description} className="mb-4" />
          <Draw />
        </section>)}
        {!results.length && <PaneState icon={Search} title="No matching examples">Try a component name or a shorter phrase.</PaneState>}
      </main>
    </AppPage>
  </div></WindowKit>;
}
