import { useEffect, useSyncExternalStore } from "react";
import { bridgeApi } from "./api";
import type { ActiveTurnInput, ChatDefaultsView, ChatSessionSettings } from "./protocol/generated/protocol";

export type { ActiveTurnInput };

export const LEGACY_ACTIVE_TURN_INPUT_KEY = "bridge.composer.activeTurnInput";

let applicationDefault: ActiveTurnInput | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit(next: ActiveTurnInput | null) {
  if (next === applicationDefault) return;
  applicationDefault = next;
  for (const listener of listeners) listener();
}

export function resolveActiveTurnInput(session: ChatSessionSettings | undefined, fallback: ActiveTurnInput | null): ActiveTurnInput {
  if (session && session.revision > 0) return session.settings.activeTurnInput;
  return fallback ?? "steer";
}

export async function migrateLegacyActiveTurnInput(view: ChatDefaultsView, storage: Pick<Storage, "getItem" | "removeItem"> = localStorage): Promise<ChatDefaultsView> {
  let legacy: string | null;
  try { legacy = storage.getItem(LEGACY_ACTIVE_TURN_INPUT_KEY); } catch { return view; }
  if (legacy === null) return view;
  let next = view;
  if (legacy === "queue" && view.application.defaults.activeTurnInput == null) {
    try {
      next = await bridgeApi.saveChatDefaults({
        projectId: null,
        expectedRevision: view.application.revision,
        defaults: { ...view.application.defaults, activeTurnInput: "queue" },
      });
    } catch { return view; }
  }
  try { storage.removeItem(LEGACY_ACTIVE_TURN_INPUT_KEY); } catch { }
  return next;
}

export function acceptApplicationChatDefaults(view: Pick<ChatDefaultsView, "application">): void {
  emit(view.application.defaults.activeTurnInput ?? null);
}

export function refreshApplicationActiveTurnInput(): Promise<void> {
  loading ??= bridgeApi.getChatDefaults(null)
    .then(view => migrateLegacyActiveTurnInput(view))
    .then(acceptApplicationChatDefaults)
    .catch(() => undefined)
    .finally(() => { loading = null; });
  return loading;
}

let loadedOnce = false;
function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => { listeners.delete(onChange); };
}

export function resetActiveTurnInputForTests(): void {
  applicationDefault = null;
  loadedOnce = false;
  loading = null;
}

export function useActiveTurnInput(session?: ChatSessionSettings): ActiveTurnInput {
  const fallback = useSyncExternalStore(subscribe, () => applicationDefault, () => null);
  useEffect(() => {
    if (loadedOnce) return;
    loadedOnce = true;
    void refreshApplicationActiveTurnInput();
  }, []);
  return resolveActiveTurnInput(session, fallback);
}
