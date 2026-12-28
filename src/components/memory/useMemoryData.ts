import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridgeApi, MEMORY_PAGE_SIZE } from "../../api";
import { friendlyError } from "../../errors";
import type {
  MemoryActivityEntry, MemoryCapabilities, MemoryCleanupSuggestion, MemoryExtractionSettings, MemoryModelSettings, MemoryProject,
  MemoryRecallStats, MemoryRetentionSettings, MemoryStory, MemoryStoryChat, MemoryTopic, NewChatMemories,
} from "../../types";
import { useLatest } from "../../useLatest";
import { ACCOUNT_SCOPE, readMemories, type MemoryList } from "./model";

/** What the screen has read. Every part is undefined until its first answer. */
export type MemoryData = {
  active?: MemoryList;
  proposed?: MemoryList;
  retired?: MemoryList;
  budget?: { held: number; max: number };
  nightly?: string;
  settings?: MemoryExtractionSettings;
  retention?: MemoryRetentionSettings;
  injection?: boolean;
  stats?: MemoryRecallStats;
  log?: MemoryActivityEntry[];
  model?: MemoryModelSettings;
  projects?: MemoryProject[];
  newChat?: NewChatMemories;
};

type Hints = { suggestions: MemoryCleanupSuggestion[]; topics: MemoryTopic[]; sources: ReadonlyMap<string, MemoryStoryChat> };
const NO_HINTS: Hints = { suggestions: [], topics: [], sources: new Map() };

/**
 * Everything the Memory screen shows, read together and read again whenever
 * memory changes anywhere. `folded` is awaited before new lists land, so a
 * row that is folding away is not cut off.
 */
export function useMemoryData(onError: (message: string) => void, folded: () => Promise<void>) {
  const [data, setData] = useState<MemoryData>({});
  const [hints, setHints] = useState<Hints>(NO_HINTS);
  const [capabilities, setCapabilities] = useState<MemoryCapabilities>();
  // Counts the reads that landed: what was read per memory or project before
  // the newest one is stale.
  const [version, setVersion] = useState(0);
  const [readingRetired, setReadingRetired] = useState(false);
  // Which read is the newest: a slow earlier one must not land over it.
  const generation = useRef(0);
  // Bumped by every memory-model write that succeeds. A read that began before
  // one must not put back the model that write replaced.
  const modelRevision = useRef(0);
  const retiredWant = useRef(0);
  const report = useLatest(onError);

  const load = useCallback(() => {
    const ticket = ++generation.current;
    const revision = modelRevision.current;
    const newest = () => ticket === generation.current;
    const patch = (part: MemoryData) => { if (newest()) setData(current => ({ ...current, ...part })); };
    const fail = (fallback: string) => (error: unknown) => { if (newest()) report.current(friendlyError(error, fallback)); };
    // These only sort, name and tidy what is listed: without them the lists
    // still show, so a failed read is not an error.
    const hint = (read: Promise<Partial<Hints>>) => { read.then(part => { if (newest()) setHints(current => ({ ...current, ...part })); }).catch(() => {}); };
    hint(bridgeApi.memoryCleanupSuggestions().then(read => ({ suggestions: read.suggestions })));
    hint(bridgeApi.memoryTopics().then(read => ({ topics: read.topics })));
    hint(bridgeApi.memorySources().then(read => ({ sources: new Map(read.chats.map(chat => [chat.sessionId, chat])) })));
    bridgeApi.memoryProjects().then(read => patch({ projects: read.projects })).catch(fail("Couldn't load your projects."));
    bridgeApi.newChatMemories().then(newChat => patch({ newChat })).catch(fail("Couldn't check what a new chat knows."));
    Promise.all([
      readMemories("active"),
      readMemories("proposed"),
      readMemories("expired", retiredWant.current),
      bridgeApi.getExtractionSettings(),
      bridgeApi.getMemoryInjection(),
      bridgeApi.memoryRecallStats(ACCOUNT_SCOPE),
      bridgeApi.memoryActivityLog(ACCOUNT_SCOPE),
      bridgeApi.getConsolidationSettings(),
      bridgeApi.getMemoryModel(),
      bridgeApi.getRetentionSettings(),
    ]).then(async ([active, proposed, retired, settings, injection, stats, log, consolidation, model, retention]) => {
      await folded();
      if (!newest()) return;
      patch({
        active, proposed, retired, settings, stats, log, retention,
        injection: injection.enabled,
        nightly: consolidation.mode,
        budget: { held: consolidation.heldRecords, max: consolidation.maxRecords },
        ...(revision === modelRevision.current ? { model } : {}),
      });
      setVersion(current => current + 1);
    }).catch(fail("Couldn't load your memories.")).finally(() => { if (newest()) setReadingRetired(false); });
  }, [folded, report]);

  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    const reads = generation;
    load();
    bridgeApi.getMemoryCapabilities().then(value => { if (active) setCapabilities(value); })
      .catch(error => { if (active) report.current(friendlyError(error, "Couldn't check what memory can do here.")); });
    void bridgeApi.onMemoryChanged(() => load()).then(fn => {
      if (active) off = fn; else fn();
    }).catch(error => { if (active) report.current(friendlyError(error, "Couldn't watch for memory changes.")); });
    return () => { active = false; reads.current += 1; off?.(); };
  }, [load, report]);

  /** One more page of what is retired. */
  const moreRetired = () => {
    retiredWant.current = (data.retired?.records.length ?? 0) + MEMORY_PAGE_SIZE;
    setReadingRetired(true);
    load();
  };
  const patch = useCallback((part: MemoryData) => setData(current => ({ ...current, ...part })), []);
  const wroteModel = useCallback((model: MemoryModelSettings) => { modelRevision.current += 1; patch({ model }); }, [patch]);

  return { data, ...hints, capabilities, version, load, patch, wroteModel, moreRetired, readingRetired };
}

/** One project's lists. */
export type Shelf = { version: number; active: MemoryList; proposed: MemoryList; retired: MemoryList };

/** The lists of the projects on screen, read when they are wanted and again
 *  when memory changes. The last lists stay up while newer ones load. */
export function useShelves(wanted: readonly string[], version: number, onError: (message: string) => void, folded: () => Promise<void>): Record<string, Shelf> {
  const [shelves, setShelves] = useState<Record<string, Shelf>>({});
  const held = useLatest(shelves);
  const report = useLatest(onError);
  const key = wanted.join("\n");
  useEffect(() => {
    if (!key) return;
    let live = true;
    const stale = key.split("\n").filter(scopeKey => held.current[scopeKey]?.version !== version);
    void Promise.all(stale.map(async scopeKey => {
      const [active, proposed, retired] = await Promise.all([readMemories("active", Infinity, scopeKey), readMemories("proposed", Infinity, scopeKey), readMemories("expired", Infinity, scopeKey)]);
      await folded();
      if (live) setShelves(current => ({ ...current, [scopeKey]: { version, active, proposed, retired } }));
    })).catch(error => { if (live) report.current(friendlyError(error, "Couldn't load what Bridge knows about this project.")); });
    return () => { live = false; };
  }, [key, version, held, report, folded]);
  return shelves;
}

/** One read per id, kept until memory changes. */
export type Answers<T> = {
  /** Reads an answer unless the newest one is already here. */
  read: (id: string) => void;
  /** The answer, `null` when it could not be read, `undefined` until then. */
  get: (id: string) => T | null | undefined;
};

/** What `ask` says about each id, asked once until `version` changes. A stale
 *  answer stays up until the next one is here. `ask` must not change. */
export function useAnswers<T>(version: number, ask: (id: string) => Promise<T>): Answers<T> {
  const [answers, setAnswers] = useState<ReadonlyMap<string, T | null>>(new Map());
  const asked = useRef(new Map<string, number>());
  return useMemo(() => ({
    get: id => answers.get(id),
    read: id => {
      if (asked.current.get(id) === version) return;
      asked.current.set(id, version);
      const land = (answer: T | null) => setAnswers(current => new Map(current).set(id, answer ?? current.get(id) ?? null));
      ask(id).then(land, () => land(null));
    },
  }), [answers, version, ask]);
}

export type Stories = Answers<MemoryStory>;
const askStory = (id: string) => bridgeApi.memoryStory(id);
export const useStories = (version: number): Stories => useAnswers(version, askStory);
