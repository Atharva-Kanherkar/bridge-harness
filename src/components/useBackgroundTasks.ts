import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  backgroundWork,
  describeBackgroundTask,
  type BackgroundOutcome,
  type BackgroundTaskView,
  type BackgroundWorkStore,
} from "../backgroundTasks";
import type { ConversationItem } from "../conversation";
import { useNow } from "../useNow";

export type BackgroundNotice = { key: string; label: string; outcome: BackgroundOutcome; more: number };

const NO_ITEMS: ConversationItem[] = [];
export const NOTICE_MS = 4000;

export function useBackgroundTasks(scope: string | undefined, store: BackgroundWorkStore = backgroundWork) {
  const work = useSyncExternalStore(store.subscribe, store.read);
  const items = work && scope && work.scope === scope ? work.items : NO_ITEMS;
  const now = useNow(items.length ? 1000 : null);
  const tasks = useMemo(() => items.map(item => describeBackgroundTask(item, now)), [items, now]);
  const [notice, setNotice] = useState<BackgroundNotice | null>(null);

  const previous = useRef<{ scope?: string; labels: Map<string, string> }>({ scope, labels: new Map() });
  useEffect(() => {
    const labels = new Map(tasks.map(task => [task.key, task.label]));
    const before = previous.current;
    previous.current = { scope, labels };
    if (before.scope !== scope) { setNotice(null); return; }
    const outcomeOf = store.read()?.scope === scope ? store.read()?.outcomeOf : undefined;
    const finished = [...before.labels].flatMap(([key, label]) => {
      if (labels.has(key)) return [];
      const outcome = outcomeOf?.(key);
      return outcome ? [{ key, label, outcome }] : [];
    });
    if (!finished.length) return;
    const shown = finished.find(task => task.outcome === "failed") ?? finished[0];
    setNotice({ ...shown, more: finished.length - 1 });
  }, [tasks, scope, store]);

  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(id);
  }, [notice]);

  return { tasks, notice } as { tasks: BackgroundTaskView[]; notice: BackgroundNotice | null };
}

export function useBackgroundTaskCount(scope: string | undefined, store: BackgroundWorkStore = backgroundWork): number {
  return useSyncExternalStore(store.subscribe, () => {
    const work = store.read();
    return work && scope && work.scope === scope ? work.items.length : 0;
  });
}
