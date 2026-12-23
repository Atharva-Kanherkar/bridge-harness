// The picture of the theme that is worn, behind the whole window. Once it is
// there, `data-picture` on <html> makes the parts of the window that lie on it
// see-through, as far as their text allows (src/index.css). Without it, in high
// contrast and while it loads, nothing about the window is different.
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { useAppearance, useDarkTheme } from "../appearance";
import { onPicture, paintedLocalCss, paintedPicture } from "../themes/active";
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
const BLUR_REACH = 10;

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

const LOCAL_CSS_ID = "bridge-theme-local-css";

export function ThemeBackdrop() {
  const half = useDarkTheme() ? "dark" : "light";
  const worn = useSyncExternalStore(onPicture, () => paintedPicture(half), () => null);
  const localCss = useSyncExternalStore(onPicture, () => paintedLocalCss(half), () => null);
  const plain = useSyncExternalStore(onPlain, wantsPlain, () => false);
  const omarchy = useAppearance().includes(" omarchy ");
  const picture = plain || omarchy ? null : worn;
  const activeCss = omarchy ? null : localCss;
  const url = usePicture(picture?.id);
  const pixels = usePixels(url);
  const shown = picture && url && pixels !== undefined ? picture : null;

  useLayoutEffect(() => {
    const existing = document.getElementById(LOCAL_CSS_ID);
    if (!activeCss) {
      existing?.remove();
      return;
    }
    const style = existing ?? Object.assign(document.createElement("style"), { id: LOCAL_CSS_ID });
    if (!existing) document.head.append(style);
    if (style.textContent !== activeCss) style.textContent = activeCss;
    return () => { style.remove(); };
  }, [activeCss]);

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
