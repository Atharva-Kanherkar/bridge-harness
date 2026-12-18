import { useEffect, useState } from "react";

export const SHOW_WORKER_CHATS_STORAGE_KEY = "bridge.missionControl.showWorkerChats";

const SHOW_WORKER_CHATS_EVENT = "bridge:mission-control-settings";

export function readShowWorkerChatsInMissionControl(storage: Pick<Storage, "getItem"> = localStorage): boolean {
  try {
    return storage.getItem(SHOW_WORKER_CHATS_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function writeShowWorkerChatsInMissionControl(
  value: boolean,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  try {
    storage.setItem(SHOW_WORKER_CHATS_STORAGE_KEY, value ? "true" : "false");
  } catch {
  }
}

export function useShowWorkerChatsInMissionControl(): [boolean, (next: boolean) => void] {
  const [value, setValue] = useState<boolean>(() => readShowWorkerChatsInMissionControl());

  useEffect(() => {
    const onExternalChange = () => setValue(readShowWorkerChatsInMissionControl());
    window.addEventListener(SHOW_WORKER_CHATS_EVENT, onExternalChange);
    window.addEventListener("storage", onExternalChange);
    return () => {
      window.removeEventListener(SHOW_WORKER_CHATS_EVENT, onExternalChange);
      window.removeEventListener("storage", onExternalChange);
    };
  }, []);

  const setShowWorkerChats = (next: boolean) => {
    writeShowWorkerChatsInMissionControl(next);
    setValue(next);
    window.dispatchEvent(new Event(SHOW_WORKER_CHATS_EVENT));
  };

  return [value, setShowWorkerChats];
}
