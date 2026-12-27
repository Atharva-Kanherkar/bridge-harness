// Whether the new-chat headline rotates through the project lines. Off by
// default: text that keeps changing above the composer competes with what the
// person came to type. Kept as a choice while we learn which one people prefer.

import { useEffect, useState } from "react";

export const ROTATING_HEADLINE_STORAGE_KEY = "bridge.newChat.rotatingHeadline";

const ROTATING_HEADLINE_EVENT = "bridge:new-chat-settings";

export function readRotatingHeadline(storage: Pick<Storage, "getItem"> = localStorage): boolean {
  try {
    return storage.getItem(ROTATING_HEADLINE_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function writeRotatingHeadline(value: boolean, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(ROTATING_HEADLINE_STORAGE_KEY, value ? "true" : "false");
  } catch {
    // A read-only storage should never stop the new-chat screen from rendering.
  }
}

/** Reads the stored preference and stays in sync with writes from any other mounted consumer. */
export function useRotatingHeadline(): [boolean, (next: boolean) => void] {
  const [value, setValue] = useState<boolean>(() => readRotatingHeadline());

  useEffect(() => {
    const onExternalChange = () => setValue(readRotatingHeadline());
    window.addEventListener(ROTATING_HEADLINE_EVENT, onExternalChange);
    window.addEventListener("storage", onExternalChange);
    return () => {
      window.removeEventListener(ROTATING_HEADLINE_EVENT, onExternalChange);
      window.removeEventListener("storage", onExternalChange);
    };
  }, []);

  const setRotatingHeadline = (next: boolean) => {
    writeRotatingHeadline(next);
    setValue(next);
    window.dispatchEvent(new Event(ROTATING_HEADLINE_EVENT));
  };

  return [value, setRotatingHeadline];
}
