import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { errorMessage } from "./errors";
import { isMacPlatform } from "./lib/platform";

export type Machine = { id: string; name: string; address: string };
export type MachinesState = {
  machines: Machine[];
  /** The machine in the window; null is this computer. */
  active: string | null;
};
export type MachineFailure = { text: string; needsUpdate: boolean };

const SHOWN_KEY = "bridge.machine";
const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const THIS_COMPUTER = isMacPlatform() ? "This Mac" : "This computer";

/** The machine this window shows, or null for this computer. It is kept for the
 *  window's life, so a reload knows at once whose folders and chats it draws. */
export function shownMachine(): Machine | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const saved: Partial<Machine> | null = JSON.parse(sessionStorage.getItem(SHOWN_KEY) ?? "null");
    if (typeof saved?.id !== "string" || typeof saved.name !== "string" || typeof saved.address !== "string") return null;
    return { id: saved.id, name: saved.name, address: saved.address };
  } catch {
    return null;
  }
}

/** Everything on screen belongs to one machine, so another one starts afresh. */
function show(machine: Machine | null) {
  if (machine) sessionStorage.setItem(SHOWN_KEY, JSON.stringify(machine));
  else sessionStorage.removeItem(SHOWN_KEY);
  window.location.reload();
}

/** The setup writes its messages for people, and they are about another machine.
 *  `friendlyError` would explain a refused SSH key as a folder on this one. */
export function machineFailure(error: unknown): MachineFailure {
  const needsUpdate = typeof error === "object" && error !== null && "needsUpdate" in error && error.needsUpdate === true;
  return { text: errorMessage(error), needsUpdate };
}

/** Null where this window cannot change machines: a browser tab, or a desktop
 *  running without its background service. */
export async function readMachines(): Promise<MachinesState | null> {
  if (!isTauri()) return null;
  const state = await invoke<MachinesState>("machines_state").catch(() => null);
  if (!state) return null;
  // Compared after the lookup: a machine missing from the list must not reload
  // the window again and again.
  const active = state.machines.find(machine => machine.id === state.active) ?? null;
  if ((active?.id ?? null) !== (shownMachine()?.id ?? null)) show(active);
  return state;
}

/** A name from this computer's SSH config that is not in the list yet. */
export type SshHost = { name: string; hostName: string | null };

export const readSshHosts = () => invoke<SshHost[]>("machines_ssh_hosts");

export const addMachine = (address: string, name: string) => invoke<Machine>("machines_add", { address, name });

export type Connecting = {
  /** Settles when the machine is shown, or with the reason it is not. */
  done: Promise<void>;
  cancel: () => void;
};

/** Connect to a machine and show it. `replaceServer` installs its server anew,
 *  which ends the work it is doing. */
export function connectMachine(machine: Machine, replaceServer: boolean, onProgress: (text: string) => void): Connecting {
  const attempt = crypto.randomUUID();
  const connect = async () => {
    // Listening first, so the first message is not missed.
    const stop = await listen<{ attempt: string; text: string }>("bridge-machine-progress", event => {
      if (event.payload.attempt === attempt) onProgress(event.payload.text);
    });
    try {
      await invoke<MachinesState>("machines_connect", { id: machine.id, update: replaceServer, attempt });
    } finally {
      stop();
    }
    show(machine);
  };
  // The attempt itself ends with an error, which is where a cancel is seen.
  return { done: connect(), cancel: () => { invoke("machines_cancel", { attempt }).catch(() => undefined); } };
}

export async function showThisComputer(): Promise<void> {
  await invoke<MachinesState>("machines_leave");
  show(null);
}

export async function forgetMachine(id: string): Promise<MachinesState> {
  const state = await invoke<MachinesState>("machines_remove", { id });
  if (shownMachine()?.id === id) show(null);
  return state;
}
