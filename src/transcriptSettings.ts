// Transcript display preferences. Stored locally, read by the transcript and
// by the Appearance page, and broadcast so flipping a switch applies to every
// open conversation without a reload.

import { useEffect, useState } from "react";
import type { ToolCallsInChat } from "./protocol/generated/protocol";

export const SHOW_THINKING_STORAGE_KEY = "bridge.transcript.showThinking";
export const AUTO_EXPAND_EDIT_ACTIVITY_STORAGE_KEY = "bridge.transcript.autoExpandEditActivity";

export const TOOL_CALLS_IN_CHAT_STORAGE_KEY = "bridge.transcript.toolCalls";

export const SHOW_THINKING_EVENT = "bridge:transcript-settings";

export function readShowThinking(storage: Pick<Storage, "getItem"> = localStorage): boolean {
  try {
    return storage.getItem(SHOW_THINKING_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

export function writeShowThinking(value: boolean, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(SHOW_THINKING_STORAGE_KEY, value ? "true" : "false");
  } catch {
    // A read-only storage should never stop the transcript from rendering.
  }
}

export function readAutoExpandEditActivity(storage: Pick<Storage, "getItem"> = localStorage): boolean {
  try {
    return storage.getItem(AUTO_EXPAND_EDIT_ACTIVITY_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function writeAutoExpandEditActivity(value: boolean, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(AUTO_EXPAND_EDIT_ACTIVITY_STORAGE_KEY, value ? "true" : "false");
  } catch {
    // A read-only storage should never stop the transcript from rendering.
  }
}

/** Every mode, in the order the setting lists them. */
export const TOOL_CALLS_IN_CHAT: readonly ToolCallsInChat[] = ["showAll", "hideSuccessful", "hideAll", "zen"];

export function isToolCallsInChat(value: unknown): value is ToolCallsInChat {
  return TOOL_CALLS_IN_CHAT.includes(value as ToolCallsInChat);
}

/** A value this build does not know hides nothing. */
export function readToolCallsInChat(storage: Pick<Storage, "getItem"> = localStorage): ToolCallsInChat {
  try {
    const stored = storage.getItem(TOOL_CALLS_IN_CHAT_STORAGE_KEY);
    return isToolCallsInChat(stored) ? stored : "showAll";
  } catch {
    return "showAll";
  }
}

export function writeToolCallsInChat(value: ToolCallsInChat, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(TOOL_CALLS_IN_CHAT_STORAGE_KEY, value);
  } catch {
    // A read-only storage should never stop the transcript from rendering.
  }
}

/** Reads the stored preference and stays in sync with writes from any other mounted consumer. */
export function useShowThinking(): [boolean, (next: boolean) => void] {
  const [value, setValue] = useState<boolean>(() => readShowThinking());

  useEffect(() => {
    const onExternalChange = () => setValue(readShowThinking());
    window.addEventListener(SHOW_THINKING_EVENT, onExternalChange);
    window.addEventListener("storage", onExternalChange);
    return () => {
      window.removeEventListener(SHOW_THINKING_EVENT, onExternalChange);
      window.removeEventListener("storage", onExternalChange);
    };
  }, []);

  const setShowThinking = (next: boolean) => {
    writeShowThinking(next);
    setValue(next);
    window.dispatchEvent(new Event(SHOW_THINKING_EVENT));
  };

  return [value, setShowThinking];
}

/** Keeps the edit-activity preference in sync across mounted consumers. */
export function useAutoExpandEditActivity(): [boolean, (next: boolean) => void] {
  const [value, setValue] = useState<boolean>(() => readAutoExpandEditActivity());

  useEffect(() => {
    const onExternalChange = () => setValue(readAutoExpandEditActivity());
    window.addEventListener(SHOW_THINKING_EVENT, onExternalChange);
    window.addEventListener("storage", onExternalChange);
    return () => {
      window.removeEventListener(SHOW_THINKING_EVENT, onExternalChange);
      window.removeEventListener("storage", onExternalChange);
    };
  }, []);

  const setAutoExpandEditActivity = (next: boolean) => {
    writeAutoExpandEditActivity(next);
    setValue(next);
    window.dispatchEvent(new Event(SHOW_THINKING_EVENT));
  };

  return [value, setAutoExpandEditActivity];
}

/** How much of the agent's tool work chats draw, in sync across mounted consumers. */
export function useToolCallsInChat(): [ToolCallsInChat, (next: ToolCallsInChat) => void] {
  const [value, setValue] = useState<ToolCallsInChat>(() => readToolCallsInChat());

  useEffect(() => {
    const onExternalChange = () => setValue(readToolCallsInChat());
    window.addEventListener(SHOW_THINKING_EVENT, onExternalChange);
    window.addEventListener("storage", onExternalChange);
    return () => {
      window.removeEventListener(SHOW_THINKING_EVENT, onExternalChange);
      window.removeEventListener("storage", onExternalChange);
    };
  }, []);

  const setToolCallsInChat = (next: ToolCallsInChat) => {
    writeToolCallsInChat(next);
    setValue(next);
    window.dispatchEvent(new Event(SHOW_THINKING_EVENT));
  };

  return [value, setToolCallsInChat];
}
