import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { GitMerge } from "lucide-react";
import { useReducedMotion } from "framer-motion";
import { LAST_DROP, MergeWatch, RAIN } from "../mergeRain";
import type { SidebarPullRequests } from "./ChatPullRequests";

/** The chats still owed a rain. Lives with the app, not the open chat, so a
 * merge in another chat waits there until that chat is opened. */
export function useMergeRain(byChat: SidebarPullRequests) {
  const watch = useRef<MergeWatch>(undefined);
  const [owed, setOwed] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const merged = (watch.current ??= new MergeWatch()).observe(byChat);
    // oxlint-disable-next-line react/set-state-in-effect -- a merge is a diff against the last committed pull requests
    if (merged.length > 0) setOwed(previous => new Set([...previous, ...merged]));
  }, [byChat]);
  const settle = useCallback((sessionId: string) => setOwed(previous => {
    if (!previous.has(sessionId)) return previous;
    const next = new Set(previous);
    next.delete(sessionId);
    return next;
  }), []);
  return { owed, settle };
}

const onVisibility = (listener: () => void) => {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};
const isVisible = () => document.visibilityState !== "hidden";

/** Purple merge marks falling once over the chat whose pull request merged.
 * It ends on the last mark's own animation, not a timer: a chat hidden behind
 * an expanded dock plays it when it is back on screen. */
export function MergeRain({ onDone }: { onDone: () => void }) {
  const reduced = useReducedMotion() ?? false;
  const visible = useSyncExternalStore(onVisibility, isVisible);
  useEffect(() => { if (reduced) onDone(); }, [reduced, onDone]);
  if (reduced || !visible) return null;
  return <div data-merge-rain="" aria-hidden="true" className="pointer-events-none absolute inset-0 z-20 overflow-hidden [container-type:size]">
    {RAIN.map((drop, index) => <span
      key={index}
      className="merge-rain-drop absolute -top-8 text-merged"
      onAnimationEnd={index === LAST_DROP ? onDone : undefined}
      style={{
        left: `${drop.left}%`,
        animationDelay: `${drop.delayMs}ms`,
        animationDuration: `${drop.durationMs}ms`,
        "--rain-ink": drop.opacity,
        "--rain-drift": `${drop.driftPx}px`,
        "--rain-tilt": `${drop.tilt}deg`,
        "--rain-turn": `${drop.turn}deg`,
      } as CSSProperties}
    >
      <GitMerge size={drop.size} strokeWidth={2} />
    </span>)}
  </div>;
}
