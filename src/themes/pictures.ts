// The picture of a theme as something the page can show: a scene that ships
// with Bridge, or a picture the person added, which the core keeps beside
// their notes. A theme never holds an address, so none is ever loaded.
import { useEffect, useState } from "react";
import { assetUrl, isAssetPath } from "../components/notes/editor/assets";
import type { ArtifactImage, ThemeFile } from "../protocol/generated/protocol";
import dune from "./scenes/dune.webp";
import duneSmall from "./scenes/dune-small.webp";
import firstLight from "./scenes/first-light.webp";
import firstLightSmall from "./scenes/first-light-small.webp";
import ridge from "./scenes/ridge.webp";
import ridgeSmall from "./scenes/ridge-small.webp";
import silk from "./scenes/silk.webp";
import silkSmall from "./scenes/silk-small.webp";
import monochrome from "./scenes/monochrome.webp";
import monochromeSmall from "./scenes/monochrome-small.webp";
import blue from "./scenes/blue.webp";
import blueSmall from "./scenes/blue-small.webp";
import purple from "./scenes/purple.webp";
import purpleSmall from "./scenes/purple-small.webp";
import pink from "./scenes/pink.webp";
import pinkSmall from "./scenes/pink-small.webp";
import red from "./scenes/red.webp";
import redSmall from "./scenes/red-small.webp";
import orange from "./scenes/orange.webp";
import orangeSmall from "./scenes/orange-small.webp";

const SCENES: Readonly<Record<string, { full: string; small: string }>> = {
  "scene:monochrome": { full: monochrome, small: monochromeSmall },
  "scene:blue": { full: blue, small: blueSmall },
  "scene:purple": { full: purple, small: purpleSmall },
  "scene:pink": { full: pink, small: pinkSmall },
  "scene:red": { full: red, small: redSmall },
  "scene:orange": { full: orange, small: orangeSmall },
  // No theme of Bridge's has these any more. Copies people saved or shared still do.
  "scene:ridge": { full: ridge, small: ridgeSmall },
  "scene:first-light": { full: firstLight, small: firstLightSmall },
  "scene:dune": { full: dune, small: duneSmall },
  "scene:silk": { full: silk, small: silkSmall },
};

/** A picture the person added, and not a scene that ships with Bridge. */
export const isOwnPicture = (picture: { id: string } | null | undefined): boolean => !!picture && !picture.id.startsWith("scene:");

type Source = () => Promise<Pick<ArtifactImage, "mime" | "data">>;
/** Where pictures of themes that are looked at and not added yet are read, by id: the page or the list they are on. The latest last. */
const elsewhere = new Map<string, Source>();
/** The pictures read there, the latest used last. One can be 13 MB of text, so only so much is kept. */
const fetched = new Map<string, Promise<string>>();
const sizes = new Map<string, number>();
const MOST_SOURCES = 1_000;
export const MOST_FETCHED = 48 * 1024 * 1024;
/** Whoever shows a picture hears when there is a new place to read it. */
const waiting = new Map<string, Set<() => void>>();
/** After a read that failed, the next ones. */
const AGAIN_MS = [2_000, 10_000, 60_000];

/** Puts `key` last. */
function renew<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
}

/**
 * Says where the picture of `theme` can be read while it is not on this Mac. A
 * picture is named by its own bytes, which `read` checks, so the same name is
 * the same picture wherever it comes from.
 */
export function pictureFrom(theme: Pick<ThemeFile, "picture">, read: (id: string) => Promise<Pick<ArtifactImage, "mime" | "data">>): void {
  const { picture } = theme;
  if (!picture || !isOwnPicture(picture)) return;
  renew(elsewhere, picture.id, () => read(picture.id));
  for (const id of elsewhere.keys()) {
    if (elsewhere.size <= MOST_SOURCES) break;
    elsewhere.delete(id);
  }
  waiting.get(picture.id)?.forEach(ask => ask());
}

function forget(id: string): void {
  fetched.delete(id);
  sizes.delete(id);
}

/** Lets go of the pictures nobody asked for in the longest time. The latest one stays, however large. */
function makeRoom(latest: string): void {
  let kept = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  for (const id of [...fetched.keys()]) {
    if (kept <= MOST_FETCHED) return;
    const size = sizes.get(id);
    if (id === latest || size === undefined) continue;
    kept -= size;
    forget(id);
  }
}

function fetchedUrl(id: string): Promise<string> | null {
  const known = fetched.get(id);
  if (known) {
    renew(fetched, id, known);
    return known;
  }
  const read = elsewhere.get(id);
  if (!read) return null;
  const found = read().then(({ mime, data }) => `data:${mime};base64,${data}`);
  fetched.set(id, found);
  found.then(url => {
    if (fetched.get(id) !== found) return;
    sizes.set(id, url.length);
    makeRoom(id);
  }, () => { if (fetched.get(id) === found) forget(id); });
  return found;
}

/** The address of picture `id`, or null when this Bridge does not have it. */
export async function pictureUrl(id: string, small = false): Promise<string | null> {
  if (Object.hasOwn(SCENES, id)) return small ? SCENES[id].small : SCENES[id].full;
  return isAssetPath(id) ? assetUrl(id).catch(() => fetchedUrl(id)).catch(() => null) : null;
}

/** [`pictureUrl`] in a component. Null until it is there, which may be after another try. */
export function usePicture(id: string | null | undefined, small = false): string | null {
  const [found, setFound] = useState<{ id: string; url: string } | null>(null);
  useEffect(() => {
    if (!id) return;
    let current = true;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () => {
      clearTimeout(timer);
      void pictureUrl(id, small).then(url => {
        if (!current) return;
        if (url) {
          stop();
          setFound({ id, url });
        } else if (elsewhere.has(id) && tries < AGAIN_MS.length) {
          clearTimeout(timer);
          timer = setTimeout(ask, AGAIN_MS[tries]);
          tries += 1;
        }
      });
    };
    const stop = () => {
      clearTimeout(timer);
      const asking = waiting.get(id);
      asking?.delete(ask);
      if (!asking?.size) waiting.delete(id);
    };
    waiting.set(id, (waiting.get(id) ?? new Set()).add(ask));
    ask();
    return () => { current = false; stop(); };
  }, [id, small]);
  return id && found?.id === id ? found.url : null;
}
