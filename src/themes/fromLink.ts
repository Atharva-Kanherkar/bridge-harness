// One press on **Add to Bridge** in a browser: the theme is added and on. It
// came without a question here, so whoever pressed gets a way back.
import { bridgeApi } from "../api";
import type { ThemeFile } from "../protocol/generated/protocol";
import { beInMode } from "../theme";
import { addShared } from "./addShared";
import { halvesOf } from "./draft";
import { isSameShared } from "./shared";
import { themes } from "./store";

export interface LinkedTheme {
  theme: ThemeFile;
  /** What was on before is on again, and a copy that is new here is gone. */
  undo: () => Promise<void>;
}

async function add(link: string): Promise<LinkedTheme> {
  const theme = await bridgeApi.takeLinkedTheme({ link });
  if (!themes.state().library) await themes.refresh();
  const { library, choice: before } = themes.state();
  // The core wrote where it comes from into it, so there is no link to add.
  const copy = await addShared(theme, null);
  const isNew = !library?.themes.some(({ id }) => id === copy.id);
  const halves = halvesOf(copy);
  // A dark theme shows nothing in light mode.
  const leaveMode = beInMode(halves);
  return {
    theme: copy,
    undo: async () => {
      leaveMode();
      for (const half of halves) if (themes.state().choice[half] === copy.id) await themes.pick(half, before[half] ?? null);
      const now = themes.state().library?.themes.find(({ id }) => id === copy.id);
      // Edited since then, it is the person's own work.
      if (isNew && now && isSameShared(now, copy)) await themes.remove(copy.id);
    },
  };
}

let last: Promise<unknown> = Promise.resolve();
/** Adds the theme `link` names and wears it. One at a time, so that a double click adds it once. */
export function addFromLink(link: string): Promise<LinkedTheme> {
  const done = last.then(() => add(link));
  last = done.catch(() => {});
  return done;
}
