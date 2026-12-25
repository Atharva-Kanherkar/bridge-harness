import { startTransition, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { appendAgentEventBatch } from "./agentEvents";
import type { AgentEvent } from "./types";
import { sameItems } from "./useStableProps";

/** Every chat's live frames, outside React: a frame reaches the parts of the
 *  app that draw it and nothing else renders. */
export interface LiveEvents {
  current(): AgentEvent[];
  append(batch: AgentEvent[]): void;
  subscribe(follower: () => void): () => void;
}

export function createLiveEvents(): LiveEvents {
  let events: AgentEvent[] = [];
  const followers = new Set<() => void>();
  return {
    current: () => events,
    append(batch) {
      const next = appendAgentEventBatch(events, batch);
      if (next === events) return;
      events = next;
      // Streamed frames draw in a transition. With a long chat or several
      // streaming at once that work fills the main thread, and a keystroke
      // would wait behind it. A transition renders in slices and gives way to
      // the keystroke. One transition for every follower: they commit together.
      startTransition(() => { for (const follower of [...followers]) follower(); });
    },
    subscribe(follower) {
      followers.add(follower);
      return () => { followers.delete(follower); };
    },
  };
}

const NO_EVENTS: AgentEvent[] = [];
const eventsOf = (store: LiveEvents, sessionId: string | undefined) =>
  sessionId === undefined ? NO_EVENTS : store.current().filter(event => event.sessionId === sessionId);

/** One chat's frames. The array stays the same one until that chat has a new
 *  frame, so another chat's stream never re-reduces this transcript. */
export function useChatEvents(store: LiveEvents, sessionId: string | undefined): AgentEvent[] {
  // What the store holds when the chat opens, drawn until its next frame.
  const opened = useMemo(() => eventsOf(store, sessionId), [store, sessionId]);
  const [held, setHeld] = useState({ opened, events: opened });
  useEffect(() => {
    if (sessionId === undefined) return;
    let drawn = opened;
    const follow = () => {
      const events = eventsOf(store, sessionId);
      if (sameItems(drawn, events)) return;
      drawn = events;
      setHeld({ opened, events });
    };
    // Frames that arrived between the render and this effect.
    startTransition(follow);
    return store.subscribe(follow);
  }, [store, sessionId, opened]);
  return held.opened === opened ? held.events : opened;
}

/** Every chat's frames. With `digest`, a frame that leaves the digest as it was
 *  renders nothing: it must cover everything the caller draws from the events. */
export function useAllEvents(store: LiveEvents, digest?: (events: readonly AgentEvent[]) => string): AgentEvent[] {
  const [held, setHeld] = useState(store.current);
  const drawn = useRef<string | undefined>(undefined);
  useEffect(() => {
    const follow = () => {
      const events = store.current();
      const next = digest?.(events);
      if (next !== undefined && next === drawn.current) return;
      drawn.current = next;
      setHeld(events);
    };
    startTransition(follow);
    return store.subscribe(follow);
  }, [store, digest]);
  return held;
}

export function ChatEventsFeed({ store, sessionId, children }: {
  store: LiveEvents;
  sessionId: string;
  children: (events: AgentEvent[]) => ReactNode;
}) {
  return <>{children(useChatEvents(store, sessionId))}</>;
}

export function AllEventsFeed({ store, digest, children }: {
  store: LiveEvents;
  digest?: (events: readonly AgentEvent[]) => string;
  children: (events: AgentEvent[]) => ReactNode;
}) {
  return <>{children(useAllEvents(store, digest))}</>;
}
