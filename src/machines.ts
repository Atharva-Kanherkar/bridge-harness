import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { errorMessage } from "./errors";
import { isMacPlatform } from "./lib/platform";

export type Machine = { id: string; name: string; address: string };
export type MachinesState = {
  machines: Machine[];
  /** The machine in the window; null is this computer. */
  active: string | null;
  updateAvailable: boolean;
};
export type MachineFailure = { text: string; needsUpdate: boolean };

const SHOWN_KEY = "bridge.machine";
const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const THIS_COMPUTER = isMacPlatform() ? "This Mac" : "This computer";

/** The machine this window shows, or null for this computer. It is kept for the
 *  window's life, so a reload knows at once whose folders and chats it draws. */
export function shownMachine(): Machine | null {
  if (typeof sessionStorage === "undefined") return null;
  const saved = sessionStorage.getItem(SHOWN_KEY);
  return saved ? JSON.parse(saved) as Machine : null;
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
  if (state && state.active !== (shownMachine()?.id ?? null)) {
    show(state.machines.find(machine => machine.id === state.active) ?? null);
  }
  return state;
}

export const addMachine = (address: string, name: string) => invoke<Machine>("machines_add", { address, name });

export async function connectMachine(machine: Machine, update = false): Promise<void> {
  await invoke<MachinesState>("machines_connect", { id: machine.id, update });
  show(machine);
}

export const cancelConnecting = () => invoke<null>("machines_cancel");

export async function showThisComputer(): Promise<void> {
  await invoke<MachinesState>("machines_leave");
  show(null);
}

export async function forgetMachine(id: string): Promise<MachinesState> {
  const state = await invoke<MachinesState>("machines_remove", { id });
  if (shownMachine()?.id === id) show(null);
  return state;
}

export const onMachineProgress = (handler: (text: string) => void): Promise<UnlistenFn> =>
  listen<string>("bridge-machine-progress", event => handler(event.payload));
