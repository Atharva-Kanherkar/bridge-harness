// The picture of the theme that is worn, behind the whole window. Once it is
// there, `data-picture` on <html> makes the parts of the window that lie on it
// see-through, as far as their text allows (src/index.css). Without it, in high
// contrast and while it loads, nothing about the window is different.
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { useAppearance, useDarkTheme } from "../appearance";
import { onPicture, paintedCss, paintedPicture } from "../themes/active";
import { cssOnPage } from "../themes/wornCss";
import { pixelsBehind } from "../themes/ownPicture";
import { usePicture } from "../themes/pictures";
import { shadeImage, type Pixels } from "../themes/shade";

const PLAIN = "(prefers-contrast: more), (prefers-reduced-transparency: reduce)";
const onPlain = (listener: () => void) => {
  const query = window.matchMedia?.(PLAIN);
  query?.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
};
const wantsPlain = () => window.matchMedia?.(PLAIN).matches ?? false;

/** How many pixels of blur move a color by about one more spot of the shade. */
const BLUR_REACH = 7;

/** The pixels of the picture at `url`. Undefined until they are read, and null when they can't be. */
function usePixels(url: string | null): Pixels | null | undefined {
  const [found, setFound] = useState<{ url: string; pixels: Pixels | null } | null>(null);
  useEffect(() => {
    if (!url) return;
    let current = true;
    void pixelsBehind(url).then(pixels => { if (current) setFound({ url, pixels }); });
    return () => { current = false; };
  }, [url]);
  return found && found.url === url ? found.pixels : undefined;
}

const CSS_ID = "bridge-theme-css";

/** `url` as CSS can name it. A picture of the person's own can come as megabytes of text, which is too much for a variable. */
async function cssAddress(url: string): Promise<string> {
  return url.startsWith("data:") ? URL.createObjectURL(await (await fetch(url)).blob()) : url;
}

export function ThemeBackdrop() {
  const half = useDarkTheme() ? "dark" : "light";
  const worn = useSyncExternalStore(onPicture, () => paintedPicture(half), () => null);
  const wornCss = useSyncExternalStore(onPicture, () => paintedCss(half), () => null);
  const plain = useSyncExternalStore(onPlain, wantsPlain, () => false);
  const omarchy = useAppearance().includes(" omarchy ");
  const picture = plain || omarchy ? null : worn;
  const css = plain || omarchy ? null : wornCss;
  const url = usePicture(picture?.id);
  const pixels = usePixels(url);
  const shown = picture && url && pixels !== undefined ? picture : null;

  useLayoutEffect(() => {
    if (!css) return;
    const { dataset } = document.documentElement;
    const style = Object.assign(document.createElement("style"), { id: CSS_ID, textContent: cssOnPage(css).text });
    document.head.append(style);
    dataset.themeCss = "";
    return () => {
      style.remove();
      delete dataset.themeCss;
    };
  }, [css]);

  // The theme's CSS can lay the picture where it wants, by the name T3 Code gives it.
  const forCss = css && shown ? url : null;
  useEffect(() => {
    if (!forCss) return;
    const { style } = document.documentElement;
    let current = true;
    let address = "";
    void cssAddress(forCss).then(made => {
      address = made;
      if (current) style.setProperty("--theme-background-image", `url("${made}")`);
      else if (made !== forCss) URL.revokeObjectURL(made);
    }, () => {});
    return () => {
      current = false;
      style.removeProperty("--theme-background-image");
      if (address && address !== forCss) URL.revokeObjectURL(address);
    };
  }, [forCss]);

  useLayoutEffect(() => {
    if (!shown || pixels === undefined) return;
    const { dataset, style } = document.documentElement;
    const options = { solid: shown.solid, reach: 1 + Math.ceil(shown.blur / BLUR_REACH) };
    const values = {
      "--picture-shade": shadeImage(pixels, shown.panel, half, options),
      "--picture-shade-side": shadeImage(pixels, shown.side, half, options),
      "--picture-at": `${shown.x}% ${shown.y}%`,
    };
    dataset.picture = "";
    for (const [name, value] of Object.entries(values)) style.setProperty(name, value);
    return () => {
      delete dataset.picture;
      for (const name of Object.keys(values)) style.removeProperty(name);
    };
  }, [shown, pixels, half]);

  if (!shown || !url) return null;
  // A blurred picture fades out at its edges, so it reaches past the window by twice the blur.
  return <div aria-hidden="true" data-theme-backdrop="" className="pointer-events-none absolute inset-0 z-0 overflow-hidden bg-background">
    <div className="absolute" style={{ inset: -2 * shown.blur, filter: shown.blur ? `blur(${shown.blur}px)` : undefined }}>
      <img alt="" draggable={false} src={url} className="size-full object-cover" style={{ objectPosition: `${shown.x}% ${shown.y}%` }} />
    </div>
    <div className="absolute inset-0 bg-background" style={{ opacity: shown.dim / 100 }} />
  </div>;
}
