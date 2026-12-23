// Settings, Themes: describe a look, start from a picture, or try on one that
// is there. Clicking a theme only shows it; keeping it is a second click.
import { useContext, useEffect, useRef, useState } from "react";
import { ImagePlus, MessageCircle } from "lucide-react";
import { bridgeApi } from "../../api";
import { errorMessage, friendlyError } from "../../errors";
import { useOmarchyTheme } from "../../omarchy";
import type { ThemeAppearance } from "../../protocol/generated/protocol";
import { useThemePreference } from "../../theme";
import { BUILT_IN_THEMES, SCENE_THEMES, useThemesState } from "../../themes/active";
import { themeEditor } from "../../themes/editor";
import { listsOf, PUBLIC_LIST, type ThemeList } from "../../themes/lists";
import { colorsOf, keepPicture, newPicture, PICTURE_TYPES, PictureRefused } from "../../themes/ownPicture";
import { themes } from "../../themes/store";
import { halfOf } from "../../themes/tokens";
import { AppTabs } from "@/components/ui/app-tabs";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupInput } from "@/components/ui/input-group";
import { SegmentedRadio } from "@/components/ui/segmented";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Select, SettingsNavContext, SettingsPage } from "../settings/kit";
import { PAGES } from "../settings/sections";
import { ListedThemes } from "./ListedThemes";
import { ThemeTile, TILES } from "./ThemeTile";
import { VsCodeThemes } from "./VsCodeThemes";
import { wear, YourThemes } from "./YourThemes";

type Tab = "explore" | "team" | "vscode" | "yours";
const TABS: { value: Tab; label: string }[] = [
  { value: "explore", label: "Explore" },
  { value: "team", label: "Your team" },
  { value: "vscode", label: "VS Code" },
  { value: "yours", label: "Yours" },
];
const HALVES: { value: ThemeAppearance; label: string }[] = [{ value: "light", label: "Light" }, { value: "dark", label: "Dark" }];
const OWN = { light: "Paper", dark: "Graphite" };
const [EVERYONE] = listsOf([]);

/** What a described look says to the agent. */
export const askForTheme = (look: string): string => `Make a theme for Bridge: ${look.trim()}`;

export function ThemesPage({ onMakeInChat }: { /** Opens a new chat with this in its composer, unsent. */ onMakeInChat?: (request: string) => void }) {
  const { resolved } = useThemePreference();
  const omarchy = useOmarchyTheme();
  const [tab, setTab] = useState<Tab>("explore");
  const [half, setHalf] = useState<ThemeAppearance>(resolved);
  // Omarchy's skin paints its own colors, so a choice here would do nothing.
  const { skin } = useThemePreference();
  const onOmarchy = skin === "omarchy" && !!omarchy;
  return <SettingsPage title={PAGES.themes.label} description={onOmarchy ? undefined : PAGES.themes.description}>
    {onOmarchy ? <p className="text-ui text-foreground/70">Bridge follows your Omarchy theme now. Choose another window background under General to use a theme from here.</p> : <>
      <MakeOne half={half} onMakeInChat={onMakeInChat} />
      <div>
        <AppTabs label="Themes" tabs={TABS} value={tab} onChange={setTab} end={<SegmentedRadio className="ml-auto shrink-0" label="Mode" value={half} options={HALVES} onChange={setHalf} />} />
        {half !== resolved && <p role="note" className="mt-4 text-meta text-foreground/65">Bridge is in {resolved} mode now. These are for {half} mode.</p>}
        <div role="tabpanel" aria-label={TABS.find(({ value }) => value === tab)!.label} className="pt-6">
          {tab === "explore" && <Explore half={half} />}
          {tab === "team" && <TeamThemes half={half} />}
          {tab === "vscode" && <VsCodeThemes />}
          {tab === "yours" && <YourThemes half={half} />}
        </div>
      </div>
    </>}
  </SettingsPage>;
}

/** The two ways to a theme of one's own. */
function MakeOne({ half, onMakeInChat }: { half: ThemeAppearance; onMakeInChat?: (request: string) => void }) {
  const [look, setLook] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const start = async (chosen: File) => {
    setBusy(true);
    setProblem("");
    try {
      const { id, pixels } = await keepPicture(chosen);
      themeEditor.createWithPicture(newPicture(id), colorsOf(pixels, half), half);
    } catch (error) {
      setProblem(error instanceof PictureRefused ? errorMessage(error) : friendlyError(error, "Couldn't use this picture."));
    }
    setBusy(false);
  };
  return <form data-settings-row="theme" className="scroll-mt-40" aria-label="Make a theme" onSubmit={event => { event.preventDefault(); if (look.trim()) onMakeInChat?.(askForTheme(look)); }}>
    <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-56 flex-1"><InputGroup>
        <InputGroupInput value={look} maxLength={500} onChange={event => setLook(event.target.value)} aria-label="Describe the look" placeholder="Describe it: quiet mountains, dark, one blue" />
      </InputGroup></span>
      <Button type="submit" disabled={!look.trim() || !onMakeInChat}><MessageCircle aria-hidden="true" />Make it in chat</Button>
      <Button type="button" variant="outline" loading={busy} disabled={busy} onClick={() => file.current?.click()}><ImagePlus aria-hidden="true" />Use a picture</Button>
      <input ref={file} type="file" accept={PICTURE_TYPES} className="hidden" aria-label="Choose a picture for a theme" onChange={event => {
        const chosen = event.target.files?.[0];
        event.target.value = "";
        if (chosen) void start(chosen);
      }} />
    </div>
    {problem && <p role="alert" className="mt-2 text-meta text-destructive">{problem}</p>}
  </form>;
}

const heading = "mb-3 text-meta font-medium text-foreground/65";

function Explore({ half }: { half: ThemeAppearance }) {
  const { library, choice } = useThemesState(themes);
  const [problem, setProblem] = useState("");
  const ours = [...SCENE_THEMES, ...BUILT_IN_THEMES].filter(theme => halfOf(theme, half));
  // A chosen theme that is gone shows Bridge's own look, so that is what is on.
  const known = ours.some(({ id }) => id === choice[half]) || library?.themes.some(({ id }) => id === choice[half]);
  return <div className="space-y-8">
    <section aria-label="By Bridge">
      <h3 className={heading}>By Bridge</h3>
      {problem && <p role="alert" className="mb-3 text-meta text-destructive">{problem}</p>}
      <ul aria-label="Themes by Bridge" className={TILES}>
        <ThemeTile card="own" theme={null} name={OWN[half]} half={half} worn={!known} onKeep={shown => wear(shown, null)} onProblem={setProblem} />
        {ours.map(theme => <ThemeTile key={theme.id} card={theme.id} theme={theme} name={theme.name} half={half} worn={choice[half] === theme.id} onKeep={shown => wear(shown, theme.id)} onProblem={setProblem} />)}
      </ul>
    </section>
    <section aria-label="By people">
      <h3 className={heading}>By people using Bridge</h3>
      <ListedThemes key={half} list={EVERYONE} half={half} />
    </section>
  </div>;
}

function TeamThemes({ half }: { half: ThemeAppearance }) {
  const open = useContext(SettingsNavContext);
  /** Null until it is known. */
  const [lists, setLists] = useState<ThemeList[] | "signed out" | null>(null);
  const [problem, setProblem] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    bridgeApi.accountStatus().then(async ({ state }) => {
      const found = state === "signed_in" ? listsOf((await bridgeApi.listCloudOwners()).owners).filter(({ id }) => id !== PUBLIC_LIST) : "signed out";
      if (current) setLists(found);
    }).catch((error: unknown) => { if (current) setProblem(friendlyError(error, "Couldn't reach Bridge Cloud.")); });
    return () => { current = false; };
  }, []);
  if (problem) return <p role="alert" className="text-meta text-destructive">{problem}</p>;
  if (!lists) return <SkeletonRows label="Opening your teams" rows={2} framed={false} />;
  if (lists === "signed out") return <div className="space-y-3 text-ui text-foreground/65">
    <p>Themes your team shares show up here. Sign in to see them.</p>
    {open && <Button variant="outline" onClick={() => open("account")}>Sign in</Button>}
  </div>;
  if (!lists.length) return <p className="text-ui text-foreground/65">You are not in a team yet. Once you are, the themes it shares show up here.</p>;
  const list = lists.find(({ id }) => id === picked) ?? lists[0];
  return <div className="space-y-4">
    {lists.length > 1 && <Select label="Team" value={list.id} options={lists.map(({ id, name }) => ({ value: id, label: name }))} onChange={setPicked} />}
    <ListedThemes key={`${list.id} ${half}`} list={list} half={half} />
  </div>;
}
