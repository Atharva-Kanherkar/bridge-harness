import { useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import type { PageComments } from "../../protocol/generated/protocol";

export interface PageCommentsState {
  comments: PageComments | null;
  take: (next: PageComments) => void;
}

export function usePageComments(pageId: string): PageCommentsState {
  const [seen, setSeen] = useState<PageComments | null>(null);
  const comments = seen?.pageId === pageId ? seen : null;

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => void bridgeApi.listPageComments(pageId).then(next => { if (alive) setSeen(next); }, () => { if (alive) setSeen(null); });
    read();
    void bridgeApi.onNotesCommentsChanged(payload => {
      if (payload.pageId !== pageId) return;
      clearTimeout(timer);
      timer = setTimeout(() => { if (alive) read(); }, 150);
    }).then(stop => { if (alive) unlisten = stop; else stop(); });
    return () => { alive = false; clearTimeout(timer); unlisten?.(); };
  }, [pageId]);

  return { comments, take: setSeen };
}
