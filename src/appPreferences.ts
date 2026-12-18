import type { AppPreferences, AppPreferenceValues } from "./protocol/generated/protocol";
import {
  isThemePreference, isThemeSkin, SKIN_STORAGE_KEY, THEME_EVENT, THEME_STORAGE_KEY, writeThemePreference, writeThemeSkin,
} from "./theme";
import {
  AUTO_EXPAND_EDIT_ACTIVITY_STORAGE_KEY, isToolCallsInChat, SHOW_THINKING_EVENT, SHOW_THINKING_STORAGE_KEY, TOOL_CALLS_IN_CHAT_STORAGE_KEY,
  writeAutoExpandEditActivity, writeShowThinking, writeToolCallsInChat,
} from "./transcriptSettings";

type Key = keyof AppPreferenceValues;
const THEME_KEYS: Key[] = ["theme", "skin"];
const TRANSCRIPT_KEYS: Key[] = ["showThinking", "autoExpandEdits", "toolCallsInChat"];
const KEYS: Key[] = [...THEME_KEYS, ...TRANSCRIPT_KEYS];

export type AppPreferencesApi = {
  getAppPreferences: () => Promise<AppPreferences>;
  saveAppPreferences: (values: AppPreferenceValues) => Promise<AppPreferences>;
  onAppPreferencesChanged: (handler: () => void) => Promise<() => void>;
};

type Store = Pick<Storage, "getItem" | "setItem">;

function raw(storage: Pick<Storage, "getItem">, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function flag(text: string | null): boolean | undefined {
  return text === "true" ? true : text === "false" ? false : undefined;
}

export function readLocalPreferences(storage: Pick<Storage, "getItem"> = localStorage): AppPreferenceValues {
  const values: AppPreferenceValues = {};
  const theme = raw(storage, THEME_STORAGE_KEY);
  if (isThemePreference(theme)) values.theme = theme;
  const skin = raw(storage, SKIN_STORAGE_KEY);
  if (isThemeSkin(skin)) values.skin = skin;
  const showThinking = flag(raw(storage, SHOW_THINKING_STORAGE_KEY));
  if (showThinking !== undefined) values.showThinking = showThinking;
  const autoExpandEdits = flag(raw(storage, AUTO_EXPAND_EDIT_ACTIVITY_STORAGE_KEY));
  if (autoExpandEdits !== undefined) values.autoExpandEdits = autoExpandEdits;
  const toolCallsInChat = raw(storage, TOOL_CALLS_IN_CHAT_STORAGE_KEY);
  if (isToolCallsInChat(toolCallsInChat)) values.toolCallsInChat = toolCallsInChat;
  return values;
}

export function changedKeys(next: AppPreferenceValues, base: AppPreferenceValues): AppPreferenceValues {
  const out: Record<string, unknown> = {};
  for (const key of KEYS) {
    if (next[key] !== undefined && next[key] !== null && next[key] !== base[key]) out[key] = next[key];
  }
  return out as AppPreferenceValues;
}

const isEmpty = (values: AppPreferenceValues) => Object.keys(values).length === 0;

export function applyLocalPreferences(values: AppPreferenceValues, storage: Store = localStorage, target: Pick<Window, "dispatchEvent"> = window): void {
  if (values.theme) writeThemePreference(values.theme, storage);
  if (values.skin) writeThemeSkin(values.skin, storage);
  if (typeof values.showThinking === "boolean") writeShowThinking(values.showThinking, storage);
  if (typeof values.autoExpandEdits === "boolean") writeAutoExpandEditActivity(values.autoExpandEdits, storage);
  if (values.toolCallsInChat) writeToolCallsInChat(values.toolCallsInChat, storage);
  if (THEME_KEYS.some(key => values[key] != null)) target.dispatchEvent(new Event(THEME_EVENT));
  if (TRANSCRIPT_KEYS.some(key => values[key] != null)) target.dispatchEvent(new Event(SHOW_THINKING_EVENT));
}

export function startAppPreferenceSync(api: AppPreferencesApi, storage: Store = localStorage, target: Pick<Window, "addEventListener" | "removeEventListener" | "dispatchEvent"> = window): () => void {
  let stopped = false;
  let rendered: AppPreferenceValues = readLocalPreferences(storage);
  let dirty: AppPreferenceValues = {};
  let saving = false;
  let revision = -1;
  const accept = (record: AppPreferences): boolean => {
    if (record.revision < revision) return false;
    revision = record.revision;
    return true;
  };
  let skipped = false;
  let hydrated = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  const retryLater = () => {
    if (stopped || retryTimer) return;
    const delay = Math.min(30_000, 1_000 * 2 ** failures);
    failures += 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void pull();
    }, delay);
  };

  const flush = () => {
    if (stopped || saving || isEmpty(dirty)) return;
    const sending = { ...dirty };
    saving = true;
    let saved = false;
    void api.saveAppPreferences(sending)
      .then(record => {
        saved = true;
        for (const key of Object.keys(sending) as Key[]) {
          if (dirty[key] === sending[key]) delete (dirty as Record<string, unknown>)[key];
        }
        accept(record);
      })
      .catch(retryLater)
      .finally(() => {
        saving = false;
        if (stopped || !saved) return;
        if (!isEmpty(dirty)) flush();
        else if (skipped) {
          skipped = false;
          void pull();
        }
      });
  };

  const save = (values: AppPreferenceValues) => {
    rendered = { ...rendered, ...values };
    dirty = { ...dirty, ...values };
    flush();
  };

  const pull = async () => {
    let record: AppPreferences;
    try {
      record = await api.getAppPreferences();
    } catch {
      retryLater();
      return;
    }
    failures = 0;
    if (stopped || !accept(record)) return;
    const seed = !hydrated;
    hydrated = true;
    const core = record.values;
    const incoming = changedKeys(core, rendered);
    for (const key of Object.keys(dirty) as Key[]) {
      if (key in incoming) skipped = true;
      delete (incoming as Record<string, unknown>)[key];
    }
    const missing: Record<string, unknown> = {};
    if (seed) for (const key of KEYS) if (core[key] == null && rendered[key] != null) missing[key] = rendered[key];
    rendered = { ...rendered, ...incoming };
    if (!isEmpty(incoming)) applyLocalPreferences(incoming, storage, target);
    if (!isEmpty(missing)) save(missing as AppPreferenceValues);
    flush();
  };

  const onLocalChange = () => {
    if (stopped) return;
    const outgoing = changedKeys(readLocalPreferences(storage), rendered);
    if (!isEmpty(outgoing)) save(outgoing);
  };

  target.addEventListener(THEME_EVENT, onLocalChange);
  target.addEventListener(SHOW_THINKING_EVENT, onLocalChange);
  let unlisten: (() => void) | undefined;
  void api.onAppPreferencesChanged(() => { void pull(); }).then(off => {
    if (stopped) off();
    else unlisten = off;
  }, () => undefined);
  void pull();

  return () => {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    target.removeEventListener(THEME_EVENT, onLocalChange);
    target.removeEventListener(SHOW_THINKING_EVENT, onLocalChange);
    unlisten?.();
  };
}
