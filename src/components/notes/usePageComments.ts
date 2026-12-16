// A synced page's comment threads (A8), reread whenever the core says they
// moved. A page that is not synced has none: `comments` stays null and the
// rail is not drawn.

import { useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import type { PageComments } from "../../protocol/generated/protocol";

export interface PageCommentsState {
  comments: PageComments | null;
  /** Take an answer from a change the person made. */
  take: (next: PageComments) => void;
}

export function usePageComments(pageId: string): PageCommentsState {
  const [seen, setSeen] = useState<PageComments | null>(null);
  const comments = seen?.pageId === pageId ? seen : null;

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A page that stopped syncing (or lost its access) has no rail.
    const read = () => void bridgeApi.listPageComments(pageId).then(next => { if (alive) setSeen(next); }, () => { if (alive) setSeen(null); });
    read();
    void bridgeApi.onNotesCommentsChanged(payload => {
      if (payload.pageId !== pageId) return;
      // A burst of changes reads once.
      clearTimeout(timer);
      timer = setTimeout(() => { if (alive) read(); }, 150);
    }).then(stop => { if (alive) unlisten = stop; else stop(); });
    return () => { alive = false; clearTimeout(timer); unlisten?.(); };
  }, [pageId]);

  return { comments, take: setSeen };
}
