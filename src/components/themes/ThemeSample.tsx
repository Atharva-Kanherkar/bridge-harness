// What a theme looks like, without putting it on: a small chat for each mode it
// has, and its main colors. Bridge and the web viewer both draw it, so it asks
// nothing of either. Every color comes out of paletteFrom, which only makes hex
// colors out of a checked theme; no text of a shared theme becomes a style.
import type { CSSProperties } from "react";
import { ChevronRight } from "lucide-react";
import type { ThemeAppearance, ThemeFile } from "../../protocol/generated/protocol";
import { paletteFrom } from "../../themes/active";
import { halvesOf } from "../../themes/draft";
import { cn } from "@/lib/utils";

const SWATCHES = ["bg-background", "bg-sidebar", "bg-foreground", "bg-primary", "bg-syn-keyword", "bg-syn-string", "bg-syn-function", "bg-syn-number"];

function Half({ theme, half, picture }: { theme: ThemeFile; half: ThemeAppearance; picture?: string | null }) {
  const palette = paletteFrom(theme, half);
  if (!palette) return null;
  // The app's own variables, set for this box only: everything in it is drawn with the classes the app uses.
  const style = Object.fromEntries(Object.entries(palette.variables).map(([name, value]) => [`--${name}`, value])) as CSSProperties;
  return <figure role="img" aria-label={`${theme.name} in ${half} mode`} data-theme-half={half} style={style} className="relative m-0 min-w-64 flex-1 overflow-hidden rounded-card border border-border bg-background font-sans text-foreground">
    {picture && <img alt="" src={picture} className="absolute inset-0 size-full object-cover" />}
    <div aria-hidden="true" className="relative flex">
      <div className={cn("flex w-24 shrink-0 flex-col gap-1 border-r border-sidebar-border p-2 text-caption text-sidebar-foreground", picture ? "bg-sidebar/85" : "bg-sidebar")}>
        <p className="m-0 px-1.5 py-1">New chat</p>
        <p className="m-0 rounded-control bg-sidebar-accent px-1.5 py-1 text-sidebar-accent-foreground">Slow login</p>
        <p className="m-0 px-1.5 py-1">Release</p>
      </div>
      <div className={cn("flex min-w-0 flex-1 flex-col items-start gap-2.5 p-3 text-meta", picture && "bg-background/70")}>
        <p className="m-0 self-end rounded-card bg-bubble px-2.5 py-1.5">Why is login slow?</p>
        <p className="m-0">It asks the server twice. <span className="text-muted-foreground">Now it asks once.</span></p>
        <p className="m-0 self-stretch overflow-hidden rounded-app bg-code px-2.5 py-2 font-mono text-caption text-code-ink">
          <span className="block text-syn-comment">{"// ask once"}</span>
          <span className="block"><span className="text-syn-keyword">await</span> <span className="text-syn-function">signIn</span>(<span className="text-syn-string">"ana"</span>, <span className="text-syn-number">3</span>)</span>
        </p>
        <span className="rounded-control bg-primary px-2 py-1 text-caption text-primary-foreground">Send</span>
      </div>
    </div>
    <div aria-hidden="true" className="relative flex gap-1.5 border-t border-border bg-card px-3 py-2">
      {SWATCHES.map(color => <span key={color} className={`size-4 rounded-full border border-border ${color}`} />)}
    </div>
  </figure>;
}

/** `picture`: the address of the theme's picture, for whoever has it. */
export function ThemeSample({ theme, picture }: { theme: ThemeFile; picture?: string | null }) {
  return <div className="flex flex-wrap gap-3">{halvesOf(theme).map(half => <Half key={half} theme={theme} half={half} picture={picture} />)}</div>;
}

/** The CSS a theme brings, to read before it is added or approved. */
export function ThemeCss({ theme }: { theme: ThemeFile }) {
  if (!theme.css) return null;
  return <details data-theme-css-text="" className="group/css text-meta text-muted-foreground">
    <summary className="flex cursor-default list-none items-center gap-1 marker:hidden"><ChevronRight aria-hidden="true" className="size-3.5 shrink-0 transition-transform group-open/css:rotate-90" />It has CSS of its own, for the look of the chat and the sidebar</summary>
    <pre className="m-0 mt-2 max-h-48 overflow-auto rounded-app bg-code p-2.5 font-mono text-caption whitespace-pre-wrap text-code-ink">{theme.css}</pre>
  </details>;
}

/** Who made a theme and under which terms, as its file says. `onOpen` opens the link where a plain link would not. */
export function ThemeCredit({ theme, onOpen }: { theme: ThemeFile; onOpen?: (url: string) => void }) {
  const { publisher, license, copyright, url } = theme.source ?? {};
  if (!publisher && !license && !copyright && !url) return null;
  const link = "underline underline-offset-2 hover:text-foreground";
  return <div data-theme-credit="" className="flex flex-col gap-1 text-meta text-muted-foreground">
    {(publisher || license) && <p className="m-0">{[publisher && `By ${publisher}`, license && `${license} license`].filter(Boolean).join(", ")}</p>}
    {copyright && <p className="m-0 max-h-24 overflow-y-auto whitespace-pre-line break-words">{copyright}</p>}
    {url && <p className="m-0"><a href={url} target="_blank" rel="noopener noreferrer" className={link} onClick={onOpen ? event => { event.preventDefault(); onOpen(url); } : undefined}>Where it comes from</a></p>}
  </div>;
}
