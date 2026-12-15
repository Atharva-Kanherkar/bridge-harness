import { BatteryFull, Search, Wifi } from "lucide-react";
import type { MenuBarLayoutToken, MenuBarSettings } from "../../protocol/generated/protocol";
import { BridgeGlyph } from "../../components/BridgeGlyph";
import { HarnessMark } from "../../components/harnessMarks";
import { cn } from "@/lib/utils";
import { EXAMPLE_REMAINING, layoutTokens } from "./layout";

/** The bars that stand for "Quota meters", filled to the example. */
function MeterMark() {
  return <span className="flex w-4 flex-col gap-0.75">{[EXAMPLE_REMAINING, 26].map(left => <span key={left} className="h-[5px] overflow-hidden rounded-xs border border-menubar-ink/70">
    <span className="block h-full bg-menubar-ink" style={{ width: `${left}%` }} />
  </span>)}</span>;
}

/** What the chosen display puts beside the icon, in the layout's own words. */
export function previewLines(settings: Pick<MenuBarSettings, "displayMode" | "statusLayout" | "separateProviderIcons">): MenuBarLayoutToken[][] {
  const custom = settings.statusLayout ?? [];
  if (!settings.separateProviderIcons && custom.flat().some(token => token !== "space" && token !== "dot")) return custom;
  const beside: Partial<Record<MenuBarSettings["displayMode"], MenuBarLayoutToken>> = { remaining: "remaining", used: "used", cost: "todayCost" };
  const token = beside[settings.displayMode];
  return [token ? ["icon", "space", token] : ["icon"]];
}

/**
 * The status item as these settings would draw it, on a strip of menu bar. The
 * numbers are examples and the caption says so: a preview that read live usage
 * would look like a reading.
 */
export function MenuBarPreview({ settings, providers }: { settings: MenuBarSettings; providers: readonly string[] }) {
  const lines = previewLines(settings);
  const marks = settings.separateProviderIcons ? providers : ["bridge"];
  const shown = settings.enabled && marks.length > 0;
  const words = lines.flat().filter(token => token !== "icon" && token !== "space" && token !== "dot").map(token => layoutTokens.find(item => item.value === token)!.label.toLowerCase());
  const caption = !settings.enabled ? "Preview · Bridge is hidden from the menu bar"
    : marks.length === 0 ? "Preview · No favorite has account usage turned on, so no icon shows"
    : words.length === 0 ? "Preview · Icon only"
    : `Preview · Example with ${EXAMPLE_REMAINING}% of the quota remaining`;
  return <figure className="mb-4 overflow-hidden rounded-control border border-foreground/10 bg-linear-to-br from-menubar-sky to-menubar-ground text-menubar-ink" data-menu-preview={shown ? "shown" : "hidden"}>
    <div aria-hidden="true" className="flex h-11 items-center justify-end gap-4 bg-menubar-strip px-5 text-ui">
      {shown && marks.map(mark => <span key={mark} data-menu-item={mark} className="flex min-h-7 items-center gap-1 rounded-control bg-menubar-item px-2 py-0.5">
        <span className={cn("flex flex-col", lines.length > 1 && "text-caption leading-tight")}>
          {lines.map((line, index) => <span key={index} className="flex items-center whitespace-pre">
            {line.map((token, position) => token === "icon"
              ? <span key={position} className="grid place-items-center">{mark !== "bridge" ? <HarnessMark harness={mark} size={15} className="text-menubar-ink" /> : settings.iconStyle === "meter" ? <MeterMark /> : <BridgeGlyph size={17} />}</span>
              : <span key={position} className="tabular-nums">{layoutTokens.find(item => item.value === token)!.example}</span>)}
          </span>)}
        </span>
      </span>)}
      <BatteryFull size={19} strokeWidth={1.6} /><Wifi size={16} strokeWidth={1.6} /><Search size={15} strokeWidth={1.6} /><span className="tabular-nums">Fri 16:24</span>
    </div>
    <figcaption className="px-5 py-3.5 text-meta text-menubar-ink/80">{caption}</figcaption>
  </figure>;
}
