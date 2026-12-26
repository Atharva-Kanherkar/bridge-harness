// Puts a theme somebody else made among the person's own, and on. They get a
// copy: nothing done to the original later reaches it.
import type { ThemeFile } from "../protocol/generated/protocol";
import { addedBefore, copyOfShared } from "./shared";
import { themes } from "./store";

/** Adds a checked theme, or finds the copy added before, wears it and answers it. `link` is where it came from. */
export async function addShared(theme: ThemeFile, link: string | null): Promise<ThemeFile> {
  if (!themes.state().library) await themes.refresh();
  const saved = themes.state().library?.themes ?? [];
  const copy = addedBefore(theme, saved) ?? copyOfShared(theme, saved, link);
  if (!saved.includes(copy)) await themes.save(copy, null);
  await themes.putOn(copy);
  return copy;
}
