// Comments around a shared page for a signed-in reader on its latest
// version: the toggle, the rail, the passages marked in the page, and a
// Comment button over a selection. Marks use the CSS Custom Highlight API,
// so the page's own DOM is never changed; a browser without it still has
// the rail.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { MessageSquare, MessageSquarePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CommentRail } from "./CommentRail";
import { ReaderFrame } from "./ReaderFrame";
import {
  anchorFor,
  commentsApi,
  locate,
  pageText,
  rangeOf,
  type WebAnchor,
  type WebComments,
} from "./comments";

const REREAD_MS = 60_000;

interface HighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}
type HighlightClass = new (...ranges: Range[]) => unknown;

function highlights(): {
  registry: HighlightRegistry;
  Highlight: HighlightClass;
} | null {
  const registry = (
    globalThis.CSS as { highlights?: HighlightRegistry } | undefined
  )?.highlights;
  const Highlight = (globalThis as { Highlight?: HighlightClass }).Highlight;
  return registry && Highlight ? { registry, Highlight } : null;
}

/** The text position under a point, in browsers that tell. */
function pointAt(x: number, y: number): { node: Node; offset: number } | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (
      x: number,
      y: number,
    ) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const position = doc.caretPositionFromPoint?.(x, y);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = doc.caretRangeFromPoint?.(x, y);
  return range
    ? { node: range.startContainer, offset: range.startOffset }
    : null;
}

export function PageComments({
  artifactId,
  version,
  title,
  fills,
  actions,
  footer,
  children,
}: {
  artifactId: string;
  version: string;
  title: string;
  fills: boolean;
  /** The page's other actions, beside the Comments button. */
  actions: ReactNode;
  footer: ReactNode;
  children: ReactNode;
}) {
  const api = useMemo(() => commentsApi(artifactId), [artifactId]);
  const root = useRef<HTMLDivElement>(null);
  const [comments, setComments] = useState<WebComments | null>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<WebAnchor | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const [ranges, setRanges] = useState<Map<string, Range>>(new Map());
  const [placed, setPlaced] = useState<Map<string, number>>(new Map());
  const [selection, setSelection] = useState<{
    top: number;
    left: number;
    range: Range;
  } | null>(null);

  const reread = useCallback(() => {
    void api.list().then(setComments);
  }, [api]);

  useEffect(() => {
    reread();
    const visible = () => {
      if (document.visibilityState === "visible") reread();
    };
    const timer = setInterval(visible, REREAD_MS);
    window.addEventListener("focus", reread);
    document.addEventListener("visibilitychange", visible);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", reread);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [reread]);

  // Find each open thread's quote in the page, again whenever the page draws
  // more (math, diagrams and images arrive late).
  useEffect(() => {
    const node = root.current;
    if (!node || !comments) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const find = () => {
      const page = pageText(node);
      const nextRanges = new Map<string, Range>();
      const nextPlaced = new Map<string, number>();
      for (const thread of comments.threads) {
        if (!thread.anchor || thread.resolved) continue;
        const spot = locate(page, thread.anchor);
        const range = spot && rangeOf(page, spot.start, spot.end);
        if (!spot || !range) continue;
        nextRanges.set(thread.thread_id, range);
        nextPlaced.set(thread.thread_id, spot.start);
      }
      setRanges(nextRanges);
      setPlaced(nextPlaced);
    };
    find();
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(find, 200);
    });
    observer.observe(node, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [comments]);

  useEffect(() => {
    const api = highlights();
    if (!api) return;
    const quiet = [...ranges]
      .filter(([id]) => id !== active || !open)
      .map(([, range]) => range);
    const lit = open && active ? ranges.get(active) : undefined;
    api.registry.set("bridge-comment", new api.Highlight(...quiet));
    if (lit) api.registry.set("bridge-comment-active", new api.Highlight(lit));
    else api.registry.delete("bridge-comment-active");
    return () => {
      api.registry.delete("bridge-comment");
      api.registry.delete("bridge-comment-active");
    };
  }, [ranges, active, open]);

  // A Comment button over a selection in the page.
  useEffect(() => {
    if (!comments?.can_comment) return;
    const changed = () => {
      const node = root.current;
      const current = window.getSelection();
      if (!node || !current || current.isCollapsed || current.rangeCount === 0)
        return setSelection(null);
      const range = current.getRangeAt(0);
      if (!node.contains(range.commonAncestorContainer))
        return setSelection(null);
      const box = range.getBoundingClientRect();
      const frame = node.getBoundingClientRect();
      setSelection({
        top: box.top - frame.top,
        left: box.left - frame.left + box.width / 2,
        range: range.cloneRange(),
      });
    };
    document.addEventListener("selectionchange", changed);
    return () => document.removeEventListener("selectionchange", changed);
  }, [comments?.can_comment]);

  const close = useCallback(() => {
    setOpen(false);
    setDraft(null);
    setActive(null);
  }, []);
  useEffect(() => {
    if (!open) return;
    const pressed = (event: KeyboardEvent) => {
      // In a comment being written, Escape must not throw the words away.
      if (event.key === "Escape" && !(event.target instanceof HTMLTextAreaElement)) close();
    };
    document.addEventListener("keydown", pressed);
    return () => document.removeEventListener("keydown", pressed);
  }, [open, close]);

  const comment = () => {
    const node = root.current;
    if (!node || !selection) return;
    const anchor = anchorFor(node, selection.range, version);
    if (!anchor) return;
    setDraft(anchor);
    setActive(null);
    setOpen(true);
    setSelection(null);
    window.getSelection()?.removeAllRanges();
  };

  // A click on a marked passage opens its thread.
  const clicked = (event: React.MouseEvent) => {
    if (!window.getSelection()?.isCollapsed) return;
    const point = pointAt(event.clientX, event.clientY);
    if (!point) return;
    for (const [threadId, range] of ranges) {
      if (range.isPointInRange(point.node, point.offset)) {
        setActive(threadId);
        setOpen(true);
        return;
      }
    }
  };

  const openCount =
    comments?.threads.filter((thread) => !thread.resolved).length ?? 0;
  return (
    <ReaderFrame
      title={title}
      fills={fills}
      footer={footer}
      actions={
        <>
          {comments && (
            <Button
              variant="ghost"
              size="compact"
              aria-pressed={open}
              onClick={() => setOpen((current) => !current)}
            >
              <MessageSquare aria-hidden="true" />
              Comments
              {openCount > 0 && (
                <span className="text-muted-foreground">{openCount}</span>
              )}
            </Button>
          )}
          {actions}
        </>
      }
      panel={
        open &&
        comments && (
          <CommentRail
            comments={comments}
            placed={placed}
            draft={draft}
            active={active}
            actions={api}
            onChanged={reread}
            onActivate={setActive}
            onCancelDraft={() => setDraft(null)}
            onClose={close}
          />
        )
      }
    >
      <div ref={root} className="relative" onClick={clicked}>
        {children}
        {selection && (
          <div
            className="absolute z-40 -translate-x-1/2 -translate-y-full pb-2 print:hidden"
            style={{ top: selection.top, left: selection.left }}
            data-comment-skip=""
          >
            <div className="rounded-panel bg-popover p-1 shadow-lg ring-1 ring-border">
              <Button
                size="compact"
                variant="ghost"
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  event.stopPropagation();
                  comment();
                }}
              >
                <MessageSquarePlus aria-hidden="true" />
                Comment
              </Button>
            </div>
          </div>
        )}
      </div>
    </ReaderFrame>
  );
}
