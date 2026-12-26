import { open, type OpenDialogOptions } from "@tauri-apps/plugin-dialog";
import { backendMode } from "./api";
import { shownMachine } from "./machines";

export type PathRequest = { title: string; hint: string; answer: (path: string | null) => void };
let askForPath: ((request: PathRequest) => void) | null = null;

/** Where the app shows its question for a path on another machine. */
export function onPathRequest(show: (request: PathRequest) => void): () => void {
  askForPath = show;
  return () => { if (askForPath === show) askForPath = null; };
}

/**
 * Pick a path on the machine the backend runs on. The desktop opens the native
 * dialog, or asks in the app when it shows another machine. A browser tab
 * talking to a daemon cannot browse that machine's disk, so it asks for the
 * path to be typed. Mock mode answers with its demo path. `cloneable` is for a
 * caller that also takes a GitHub repository.
 */
export async function pickPath({ cloneable = false, ...options }: OpenDialogOptions & { title: string; cloneable?: boolean }, demoPath: string): Promise<string | null> {
  const mode = backendMode();
  const machine = shownMachine();
  if (mode === "tauri" && machine) {
    const ask = askForPath;
    if (!ask) return null;
    const hint = `The full ${options.directory ? "folder path" : "path"} on ${machine.name}${cloneable ? ", or a GitHub repository to clone there" : ""}.`;
    return new Promise(answer => ask({ title: options.title, hint, answer }));
  }
  if (mode === "tauri") {
    const chosen = await open({ ...options, multiple: false });
    return (Array.isArray(chosen) ? chosen[0] : chosen) ?? null;
  }
  if (mode === "web") {
    const typed = window.prompt(`${options.title}\n\nType its full path on the machine running bridged.`);
    return typed?.trim() || null;
  }
  return demoPath;
}

/** Whether a file dialog here shows the disk the agents work on. A browser tab's
 *  does not, and neither does a window on another machine. */
export const canPickFiles = () => backendMode() !== "web" && !shownMachine();

/** Pick files of any type, several at once. */
export async function pickFiles(title: string, demoPath: string): Promise<string[]> {
  if (backendMode() === "tauri") return (await open({ title, multiple: true })) ?? [];
  return [demoPath];
}
