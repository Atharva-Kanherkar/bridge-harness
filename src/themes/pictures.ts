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

const SCENES: Readonly<Record<string, { full: string; small: string }>> = {
  "scene:ridge": { full: ridge, small: ridgeSmall },
  "scene:first-light": { full: firstLight, small: firstLightSmall },
  "scene:dune": { full: dune, small: duneSmall },
  "scene:silk": { full: silk, small: silkSmall },
};

/** A picture the person added, and not a scene that ships with Bridge. */
export const isOwnPicture = (picture: { id: string } | null | undefined): boolean => !!picture && !picture.id.startsWith("scene:");

/** Pictures of themes that are looked at and not added yet, by id, from the page or the list they are on. */
const elsewhere = new Map<string, () => Promise<Pick<ArtifactImage, "mime" | "data">>>();
const fetched = new Map<string, Promise<string>>();

/**
 * Says where the picture of `theme` can be read while it is not on this Mac. A
 * picture is named by its own bytes, which `read` checks, so the same name is
 * the same picture wherever it comes from.
 */
export function pictureFrom(theme: Pick<ThemeFile, "picture">, read: (id: string) => Promise<Pick<ArtifactImage, "mime" | "data">>): void {
  const { picture } = theme;
  if (picture && isOwnPicture(picture)) elsewhere.set(picture.id, () => read(picture.id));
}

function fetchedUrl(id: string): Promise<string> | null {
  const read = elsewhere.get(id);
  if (!read) return null;
  const found = fetched.get(id) ?? read().then(({ mime, data }) => `data:${mime};base64,${data}`);
  fetched.set(id, found);
  found.catch(() => fetched.delete(id));
  return found;
}

/** The address of picture `id`, or null when this Bridge does not have it. */
export async function pictureUrl(id: string, small = false): Promise<string | null> {
  if (Object.hasOwn(SCENES, id)) return small ? SCENES[id].small : SCENES[id].full;
  return isAssetPath(id) ? assetUrl(id).catch(() => fetchedUrl(id)).catch(() => null) : null;
}

/** [`pictureUrl`] in a component. Null until it is there. */
export function usePicture(id: string | null | undefined, small = false): string | null {
  const [found, setFound] = useState<{ id: string; url: string | null } | null>(null);
  useEffect(() => {
    if (!id) return;
    let current = true;
    void pictureUrl(id, small).then(url => { if (current) setFound({ id, url }); });
    return () => { current = false; };
  }, [id, small]);
  return id && found?.id === id ? found.url : null;
}
