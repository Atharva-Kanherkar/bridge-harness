import { useCallback, useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import type { LivePageState, NotePeer, PageCursor } from "../../protocol/generated/protocol";

export interface LivePage {
  live: LivePageState;
  peers: NotePeer[];
  cursor: (cursor: PageCursor) => void;
}

interface Seen {
  pageId: string;
  live: LivePageState;
  peers: NotePeer[];
}

const NOBODY: NotePeer[] = [];

export function useLivePage(pageId: string): LivePage {
  const [seen, setSeen] = useState<Seen | null>(null);
  const current = seen?.pageId === pageId ? seen : null;

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    void bridgeApi.onNotesPresenceChanged(payload => {
      if (payload.pageId === pageId) setSeen({ pageId, live: payload.live, peers: payload.peers });
    }).then(stop => { if (alive) unlisten = stop; else stop(); });
    void bridgeApi.setActivePage({ pageId }).then(active => {
      if (alive && active.pageId === pageId) setSeen(before => (before?.pageId === pageId ? { ...before, live: active.live } : { pageId, live: active.live, peers: NOBODY }));
    }).catch(() => {});
    return () => {
      alive = false;
      unlisten?.();
      void bridgeApi.setActivePage({ pageId: null }).catch(() => {});
    };
  }, [pageId]);

  const cursor = useCallback((at: PageCursor) => {
    void bridgeApi.setActivePage({ pageId, cursor: at }).catch(() => {});
  }, [pageId]);

  return { live: current?.live ?? "off", peers: current?.peers ?? NOBODY, cursor };
}
