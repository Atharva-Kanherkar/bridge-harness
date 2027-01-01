// The mark a harness wears: in the startup row, the sidebar, the model control,
// and every Settings row that names a runtime. Inline SVG, no external asset
// fetches — the same rules `connectorLogos.tsx` follows, and for the same reason.
//
// These are the vendors' own marks, drawn from their published paths, not
// stand-ins. Earlier this file generated radially symmetric figures so that a
// slow rotation would scintillate; the rotation is gone (a brand mark that spins
// reads as a logo being spun), and with it the reason to invent shapes.
//
// The mark is **never load-bearing**: the row that shows it always also names
// the harness in the label beside it, so a session on an agent Bridge has no
// mark for reads exactly the same. That matters because the harness id space is
// open (see `harnessLabel`) — a mark is a nicety for the built-ins, not a
// requirement for the fifth.
//
// Color rules, from the design: Claude and OpenCode carry one tint each; OpenAI
// is drawn in the foreground ink and never in a green; Pi wears its own
// one-colour variant in the same ink; Cursor keeps its own five
// facet greys, which invert between Graphite and Paper through the
// `--cursor-facet-*` tokens in `src/index.css`.

import { useId, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";
import { levelToneProps, type LevelTone, type LogoTone } from "@/components/ui/level-slider";
import { BRIDGE_ICON_PATH } from "../brand/bridgeIcon";
import { useRegistryIcon } from "../acpRegistry";
import { parseThemeColor, themeOklchToRgb, themeRgbToHexColor } from "../themes/color";

/** OpenAI's mark, worn by Codex. Foreground ink, never a tint. */
const OPENAI_PATH = "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z";

/** Anthropic's mark, worn by Claude Code. */
const CLAUDE_PATH = "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z";

/** OpenCode's frame. The inner block is the same ink at 45%. */
const OPENCODE_FRAME_PATH = "M2.4 0h19.2v24H2.4zM7.2 4.8v14.4h9.6V4.8z";

/** Pi's mark, from its one-colour variant (pi.dev/favicon.svg, a 560 grid in
 *  140-unit steps), inset to 20 units. The coloured logo is the same geometry;
 *  its three hues would be the loudest thing in achromatic chrome. */
const PI_PATHS = [
  "M17 12H12V7H2V2H17V12Z",
  "M22 22H17V12H22V22Z",
  "M7 22H2V7H7V12H12V17H7V22Z",
];

/** xAI's mark, worn by Grok Build. Drawn on a 1024 grid, scaled into the 24 box. */
const GROK_PATHS = [
  "M395.479 633.828L735.91 381.105C752.599 368.715 776.454 373.548 784.406 392.792C826.26 494.285 807.561 616.253 724.288 699.996C641.016 783.739 525.151 802.104 419.247 760.277L303.556 814.143C469.49 928.202 670.987 899.995 796.901 773.282C896.776 672.843 927.708 535.937 898.785 412.476L899.047 412.739C857.105 231.37 909.358 158.874 1016.4 10.6326C1018.93 7.11771 1021.47 3.60279 1024 0L883.144 141.651V141.212L395.392 633.916",
  "M325.226 695.251C206.128 580.84 226.662 403.776 328.285 301.668C403.431 226.097 526.549 195.254 634.026 240.596L749.454 186.994C728.657 171.88 702.007 155.623 671.424 144.2C533.19 86.9942 367.693 115.465 255.323 228.382C147.234 337.081 113.244 504.215 171.613 646.833C215.216 753.423 143.739 828.818 71.7385 904.916C46.2237 931.893 20.6216 958.87 0 987.429L325.139 695.339",
];

/** Google Antigravity's published arch mark on a 16 box, scaled into the 24 box.
 *  The ACP Registry publishes a monochrome SVG (`fill="currentColor"`), which
 *  would tint into flat grey; this paints it with Google's four brand stops
 *  from `src/index.css` so it stays vivid in both Graphite and Paper. */
const ANTIGRAVITY_PATH = "M14.1452 14.6818C14.9937 15.3182 16.2664 14.894 15.0997 13.7273C11.5998 10.3333 12.3421 1 7.99366 1C3.64518 1 4.3876 10.3333 0.887603 13.7273C-0.385123 15 0.993664 15.3182 1.84215 14.6818C5.13002 12.4545 4.9179 8.5303 7.99366 8.5303C11.0694 8.5303 10.8573 12.4545 14.1452 14.6818Z";

/** A gapped ring: a spinner, which needs no brand knowledge to be right. */
const UNKNOWN_PATH = "M12 3.4A8.6 8.6 0 1 1 3.4 12";

/** Bridge's own routing, drawn with the canonical B mark.
 *
 *  Not a vendor mark: `bridge` is the harness id for "Bridge picks the runtime",
 *  and it shows up wherever a preset or a default has not named a provider. The
 *  gapped-ring fallback reads as a spinner there, which is the one thing it is
 *  not, so this is Bridge's own achromatic glyph rather than a stand-in. */

/** Cursor's five facets, dark to light, plus the outline. The values live in
 *  `src/index.css` so Paper can invert the ladder without a second component. */
const CURSOR_FACETS: { points: string; facet: string }[] = [
  { points: "12.00 3.40 19.45 7.70 4.55 7.70", facet: "fill-cursor-facet-mid" },
  { points: "4.55 7.70 19.45 7.70 12 12", facet: "fill-cursor-facet-lightest" },
  { points: "4.55 7.70 12 12 12.00 20.60 4.55 16.30", facet: "fill-cursor-facet-light" },
  { points: "19.45 7.70 19.45 16.30 12.00 20.60", facet: "fill-cursor-facet-darkest" },
  { points: "12 12 19.45 7.70 12.00 20.60", facet: "fill-cursor-facet-lighter" },
];

/** Tint stays beside the figure so adding a harness cannot update only one. */
const TINTS: Record<string, string> = {
  claude: "text-harness-claude",
  opencode: "text-harness-opencode",
  // OpenAI, Cursor, and Antigravity own their color: OpenAI in page ink,
  // Cursor in its five facet greys, Antigravity in its four-stop gradient.
  codex: "text-foreground",
  cursor: "text-foreground",
  grok: "text-foreground",
  pi: "text-foreground",
  antigravity: "text-foreground",
  "antigravity-acp": "text-foreground",
};

/** The tint class for a harness id — muted ink for one Bridge does not know. */
export function harnessTintClass(harness?: string | null): string {
  return (harness && TINTS[harness]) || "text-muted-foreground";
}

/** The thinking slider's color for each mark drawn here that has one. A mark in
 *  page ink or grays is absent, and its slider is gray. */
const LEVEL_TONES: Record<string, LevelTone> = {
  claude: "claude",
  opencode: "opencode",
  antigravity: "antigravity",
  "antigravity-acp": "antigravity",
};

/** The thinking slider's color for a harness: its mark's own, or the main color
 *  of the logo the ACP Registry publishes for it. */
export function useHarnessLevelTone(harness: string): LevelTone {
  const drawn = DRAWN_MARKS.has(harness);
  const logo = useLogoSample(useRegistryIcon(drawn ? null : harness));
  return (drawn ? LEVEL_TONES[harness] : logo.tone) ?? "neutral";
}

// Chart series colours. Distinct from the mark tints above: Codex and Cursor
// draw their marks in ink, but a chart needs every series to carry a hue, and
// the palette is tuned per appearance (see index.css).
// Colour follows the harness, never its rank in a legend.
const ANTIGRAVITY_CHART = { stroke: "stroke-chart-antigravity", fill: "fill-chart-antigravity", wash: "fill-chart-antigravity/15", dot: "bg-chart-antigravity", text: "text-chart-antigravity" };
// `ink`: a series drawn in page ink where a screen asks for it, so text on it flips.
const CHART: Record<string, { stroke: string; fill: string; wash: string; dot: string; text: string; ink?: boolean }> = {
  codex: { stroke: "stroke-chart-codex", fill: "fill-chart-codex", wash: "fill-chart-codex/15", dot: "bg-chart-codex", text: "text-chart-codex", ink: true },
  cursor: { stroke: "stroke-chart-cursor", fill: "fill-chart-cursor", wash: "fill-chart-cursor/15", dot: "bg-chart-cursor", text: "text-chart-cursor" },
  claude: { stroke: "stroke-chart-claude", fill: "fill-chart-claude", wash: "fill-chart-claude/15", dot: "bg-chart-claude", text: "text-chart-claude" },
  opencode: { stroke: "stroke-chart-opencode", fill: "fill-chart-opencode", wash: "fill-chart-opencode/15", dot: "bg-chart-opencode", text: "text-chart-opencode" },
  antigravity: ANTIGRAVITY_CHART,
  "antigravity-acp": ANTIGRAVITY_CHART,
};
const CHART_FALLBACK = { stroke: "stroke-muted-foreground", fill: "fill-muted-foreground", wash: "fill-muted-foreground/15", dot: "bg-muted-foreground", text: "text-muted-foreground" };

/** SVG stroke class for a harness's line or arc. */
export function harnessChartStroke(harness?: string | null): string {
  return ((harness && CHART[harness]) || CHART_FALLBACK).stroke;
}

/** SVG fill class for a harness's bar. */
export function harnessChartFill(harness?: string | null): string {
  return ((harness && CHART[harness]) || CHART_FALLBACK).fill;
}

/** SVG fill class for a harness's area wash: the hue at low opacity. */
export function harnessChartWash(harness?: string | null): string {
  return ((harness && CHART[harness]) || CHART_FALLBACK).wash;
}

/** Background class for a harness's legend swatch or meter bar. */
export function harnessChartDot(harness?: string | null): string {
  return ((harness && CHART[harness]) || CHART_FALLBACK).dot;
}

/** `currentColor` carrier for SVG marks that inherit their colour. */
export function harnessChartText(harness?: string | null): string {
  return ((harness && CHART[harness]) || CHART_FALLBACK).text;
}

/** Text set on a harness's own fill. Usage draws Codex in page ink, so its
 *  first three tile depths take the page's colour instead. */
export function harnessChartOnFill(harness: string | null | undefined, depth: number): string {
  return harness && CHART[harness]?.ink && depth < 3 ? "fill-background" : "fill-foreground";
}

function figure(harness: string | null | undefined, gradientId: string) {
  switch (harness) {
    case "codex":
      return <path d={OPENAI_PATH} fill="currentColor" />;
    case "claude":
      return <path d={CLAUDE_PATH} fill="currentColor" />;
    case "opencode":
      return <>
        <path d={OPENCODE_FRAME_PATH} fill="currentColor" fillRule="evenodd" />
        <rect x="7.2" y="9.6" width="9.6" height="9.6" className="fill-current opacity-45" />
      </>;
    case "pi":
      return <>{PI_PATHS.map(d => <path key={d} d={d} fill="currentColor" />)}</>;
    case "grok":
      return <g transform="scale(0.0234375)">{GROK_PATHS.map(d => <path key={d.slice(0, 24)} d={d} fill="currentColor" />)}</g>;
    case "antigravity":
    case "antigravity-acp":
      return <>
        <defs>
          <linearGradient id={gradientId} x1="0" y1="15" x2="16" y2="1" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--antigravity-blue)" />
            <stop offset="38%" stopColor="var(--antigravity-red)" />
            <stop offset="70%" stopColor="var(--antigravity-yellow)" />
            <stop offset="100%" stopColor="var(--antigravity-green)" />
          </linearGradient>
        </defs>
        <g transform="scale(1.5)">
          <path d={ANTIGRAVITY_PATH} fill={`url(#${gradientId})`} />
        </g>
      </>;
    case "bridge":
      return <g transform="scale(0.75)"><path d={BRIDGE_ICON_PATH} fill="currentColor" fillRule="evenodd" /></g>;
    case "cursor":
      return <>
        {CURSOR_FACETS.map(face => <polygon key={face.points} points={face.points} className={face.facet} />)}
        <polygon
          points="12.00 3.40 19.45 7.70 19.45 16.30 12.00 20.60 4.55 16.30 4.55 7.70"
          fill="none"
          strokeWidth={0.6}
          strokeLinejoin="round"
          className="stroke-cursor-facet-light"
        />
      </>;
    default:
      return <path d={UNKNOWN_PATH} stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" fill="none" />;
  }
}


/**
 * A harness's mark.
 *
 * `live` adds the breathe. Callers pass `live={false}` under
 * `prefers-reduced-motion` rather than relying on the stylesheet's global
 * animation freeze, so the frame that shows is the one this file drew and not
 * whichever frame the freeze happened to catch.
 */
export function HarnessMark({ harness, size = 14, live = false, className }: {
  harness?: string | null;
  size?: number;
  live?: boolean;
  className?: string;
}) {
  const registryIcon = useRegistryIcon(harness && !DRAWN_MARKS.has(harness) ? harness : null);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const filterId = `harness-ink-${uid}`;
  const gradientId = `harness-grad-${uid}`;
  const frame = useRef<SVGSVGElement>(null);
  // Every live mark breathes on the page's clock, so a mark that takes over
  // from another in the same place carries on mid-breath.
  useLayoutEffect(() => {
    if (!live) return;
    for (const breath of frame.current?.getAnimations?.() ?? []) breath.startTime = 0;
  }, [live]);
  return (
    <svg
      ref={frame}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      data-harness={harness ?? "unknown"}
      data-registry-icon={registryIcon ? "true" : undefined}
      className={cn("shrink-0", harnessTintClass(harness), live && "harness-mark-live", className)}
      aria-hidden="true"
    >
      {registryIcon ? <RegistryFigure icon={registryIcon} filterId={filterId} /> : figure(harness, gradientId)}
    </svg>
  );
}

/**
 * A registry entry's logo before it is installed (the catalog row), in the
 * same tinted frame as a harness mark; uses Bridge's drawn mark when one
 * exists for `harness`, else the registry SVG or the generic mark.
 */
export function RegistryLogo({ icon, harness, size = 14, className }: { icon?: string; harness?: string; size?: number; className?: string }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const filterId = `registry-ink-${uid}`;
  const gradientId = `registry-grad-${uid}`;
  const drawn = Boolean(harness && DRAWN_MARKS.has(harness));
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      data-harness={drawn ? harness : undefined}
      className={cn("shrink-0 text-foreground", className)}
      aria-hidden="true"
      data-registry-icon={!drawn && icon ? "true" : undefined}
    >
      {drawn ? figure(harness, gradientId) : icon ? <RegistryFigure icon={icon} filterId={filterId} /> : figure(null, gradientId)}
    </svg>
  );
}

/** Harnesses with a mark drawn in this file; every other id may borrow its
 *  logo from the ACP Registry. */
const DRAWN_MARKS = new Set(["codex", "claude", "opencode", "pi", "grok", "antigravity", "antigravity-acp", "bridge", "cursor"]);

/**
 * A registry agent's own logo.
 *
 * The daemon sends the SVG as a `data:` URL, and it is drawn as an image, never
 * inlined, so nothing inside it can run. An image cannot inherit
 * `currentColor`, so for a one-color logo the filter floods one ink into the
 * logo's alpha: its own color as the thinking slider shows it, or the mark's
 * ink when it is black, white or gray. A logo in several colors (a filled
 * background, a two-tone mark) would flood into a solid block, so it is drawn
 * as published.
 */
function RegistryFigure({ icon, filterId }: { icon: string; filterId: string }) {
  const { ownColours, tone } = useLogoSample(icon);
  const box = { href: icon, x: 1, y: 1, width: 22, height: 22, preserveAspectRatio: "xMidYMid meet" };
  if (ownColours) return <image {...box} />;
  return <g {...(tone && levelToneProps(tone))} className={tone ? "text-level" : undefined}>
    <defs>
      <filter id={filterId} colorInterpolationFilters="sRGB">
        <feFlood floodColor="currentColor" />
        <feComposite in2="SourceAlpha" operator="in" />
      </filter>
    </defs>
    <image {...box} filter={`url(#${filterId})`} />
  </g>;
}

/** `ownColours`: it uses more than one. `tone`: its main color, null for a logo
 *  in black, white or gray. */
type LogoSample = { ownColours: boolean; tone: LogoTone | null };
const UNREAD_LOGO: LogoSample = { ownColours: false, tone: null };
/** Measured once per logo, on first draw. */
const logoSamples = new Map<string, LogoSample>();
const logoMeasuring = new Set<string>();
const logoListeners = new Set<() => void>();

/**
 * Count the distinct colours a logo really uses: its opaque pixels, colours
 * quantized, and only colours covering a meaningful share. Two or more means
 * the logo carries its own palette.
 */
export function countLogoColours(pixels: Uint8ClampedArray): number {
  const counts = new Map<number, number>();
  let opaque = 0;
  for (let index = 0; index + 3 < pixels.length; index += 4) {
    if (pixels[index + 3] < 128) continue;
    opaque += 1;
    const key = ((pixels[index] >> 5) << 6) | ((pixels[index + 1] >> 5) << 3) | (pixels[index + 2] >> 5);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (opaque === 0) return 0;
  return [...counts.values()].filter(count => count / opaque >= 0.08).length;
}

/** Below this spread between its channels, out of 255, a pixel counts as gray. */
const GRAY_SPREAD = 40;
const HUE_BINS = 12;

/**
 * The main color of a logo: of its opaque pixels that are not gray, the hue
 * family with the most color in it, averaged, then held to a perceived
 * lightness (OKLCH) that shows on each appearance's popover. Null when such
 * pixels cover less than the share `countLogoColours` asks of a color.
 */
export function logoTone(pixels: Uint8ClampedArray): LogoTone | null {
  const bins = Array.from({ length: HUE_BINS }, () => ({ weight: 0, red: 0, green: 0, blue: 0 }));
  let opaque = 0;
  let coloured = 0;
  for (let index = 0; index + 3 < pixels.length; index += 4) {
    if (pixels[index + 3] < 128) continue;
    opaque += 1;
    const [red, green, blue] = pixels.subarray(index, index + 3);
    const { hue, spread } = hueOf(red, green, blue);
    if (spread < GRAY_SPREAD) continue;
    coloured += 1;
    // Rounded, so the reds on both sides of 0 degrees share a bin.
    const bin = bins[Math.round(hue / (360 / HUE_BINS)) % HUE_BINS];
    bin.weight += spread;
    bin.red += red * spread;
    bin.green += green * spread;
    bin.blue += blue * spread;
  }
  if (!coloured || coloured / opaque < 0.08) return null;
  const main = bins.reduce((best, bin) => (bin.weight > best.weight ? bin : best));
  const mean = parseThemeColor(`rgb(${main.red / main.weight} ${main.green / main.weight} ${main.blue / main.weight})`)!.color;
  const at = (least: number, most: number) => themeRgbToHexColor(themeOklchToRgb({ ...mean, L: Math.min(most, Math.max(least, mean.L)) }));
  return { light: at(0.45, 0.65), lightHot: at(0.38, 0.48), dark: at(0.62, 0.82), darkHot: at(0.8, 0.88) };
}

/** Hue in degrees, and the spread between channels. */
function hueOf(red: number, green: number, blue: number) {
  const max = Math.max(red, green, blue);
  const spread = max - Math.min(red, green, blue);
  if (spread === 0) return { hue: 0, spread };
  const sixth = max === red ? (green - blue) / spread : max === green ? (blue - red) / spread + 2 : (red - green) / spread + 4;
  return { hue: (sixth * 60 + 360) % 360, spread };
}

/**
 * Sample a loaded logo on a 32×32 canvas. A logo whose pixels cannot be read
 * (for example when WebKit taints a canvas drawn from an SVG with
 * `<foreignObject>`) counts as one-ink and gray.
 */
export function sampleLogo(
  context: Pick<CanvasRenderingContext2D, "drawImage" | "getImageData">,
  image: CanvasImageSource,
): LogoSample {
  try {
    context.drawImage(image, 0, 0, 32, 32);
    const pixels = context.getImageData(0, 0, 32, 32).data;
    return { ownColours: countLogoColours(pixels) >= 2, tone: logoTone(pixels) };
  } catch {
    return UNREAD_LOGO;
  }
}

function measureLogo(icon: string) {
  if (logoMeasuring.has(icon) || typeof Image === "undefined" || typeof document === "undefined") return;
  logoMeasuring.add(icon);
  const image = new Image();
  image.onload = () => {
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    const context = canvas.getContext("2d");
    if (!context) return;
    logoSamples.set(icon, sampleLogo(context, image));
    for (const listener of logoListeners) listener();
  };
  image.src = icon;
}

function useLogoSample(icon: string | undefined): LogoSample {
  return useSyncExternalStore(
    listener => {
      logoListeners.add(listener);
      if (icon) measureLogo(icon);
      return () => logoListeners.delete(listener);
    },
    () => (icon && logoSamples.get(icon)) || UNREAD_LOGO,
    () => UNREAD_LOGO,
  );
}
