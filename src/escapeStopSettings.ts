// What Escape in the message box does to a running turn. Stored locally, and
// broadcast so a change applies to the open chat without a reload.

import { useEffect, useState } from "react";

export type EscapeStopBehavior = "confirm" | "stop" | "ignore";

export const ESCAPE_STOP_STORAGE_KEY = "bridge.composer.escapeToStop";

const ESCAPE_STOP_EVENT = "bridge:escape-stop-settings";

/** The presses that stop a turn, as the shortcuts sheet and the Stop tooltip write them. */
export const ESCAPE_STOP_KEYS: Record<EscapeStopBehavior, { sheet: string; tip: string } | undefined> = {
  confirm: { sheet: "esc esc", tip: "Esc twice" },
  stop: { sheet: "esc", tip: "Esc" },
  ignore: undefined,
};

/** Absent or unknown means `confirm`: a stray Escape must not end a long turn. */
export function readEscapeStop(storage: Pick<Storage, "getItem"> = localStorage): EscapeStopBehavior {
  try {
    const stored = storage.getItem(ESCAPE_STOP_STORAGE_KEY);
    return stored === "stop" || stored === "ignore" ? stored : "confirm";
  } catch {
    return "confirm";
  }
}

export function writeEscapeStop(value: EscapeStopBehavior, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(ESCAPE_STOP_STORAGE_KEY, value);
  } catch {
    // A read-only storage should never stop the composer from rendering.
  }
}

/** Reads the stored preference and stays in sync with writes from any other mounted consumer. */
export function useEscapeStopBehavior(): [EscapeStopBehavior, (next: EscapeStopBehavior) => void] {
  const [value, setValue] = useState<EscapeStopBehavior>(() => readEscapeStop());

  useEffect(() => {
    const onExternalChange = () => setValue(readEscapeStop());
    window.addEventListener(ESCAPE_STOP_EVENT, onExternalChange);
    window.addEventListener("storage", onExternalChange);
    return () => {
      window.removeEventListener(ESCAPE_STOP_EVENT, onExternalChange);
      window.removeEventListener("storage", onExternalChange);
    };
  }, []);

  const setBehavior = (next: EscapeStopBehavior) => {
    writeEscapeStop(next);
    setValue(next);
    window.dispatchEvent(new Event(ESCAPE_STOP_EVENT));
  };

  return [value, setBehavior];
}
