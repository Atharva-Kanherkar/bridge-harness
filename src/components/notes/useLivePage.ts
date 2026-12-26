// The page in front of the person, told to the core (`notes/set_active_page`)
// so a synced page they edit opens its live lane (A7), and who else is on it.

import { useCallback, useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import type { LivePageState, NotePeer, PageCursor } from "../../protocol/generated/protocol";

export interface LivePage {
  live: LivePageState;
  peers: NotePeer[];
  /** Where the person's caret is now. */
  cursor: (cursor: PageCursor) => void;
}

interface Seen {
  pageId: string;
  live: LivePageState;
  peers: NotePeer[];
}

const NOBODY: NotePeer[] = [];

/** `visible` is false while the page is mounted but out of sight, as in a
 *  closed dock: it is then not the page in front of the person. */
export function useLivePage(pageId: string, visible = true): LivePage {
  // Kept with the page it is about, so another page starts from nothing.
  const [seen, setSeen] = useState<Seen | null>(null);
  const current = seen?.pageId === pageId ? seen : null;

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    void bridgeApi.onNotesPresenceChanged(payload => {
      if (payload.pageId === pageId) setSeen({ pageId, live: payload.live, peers: payload.peers });
    }).then(stop => { if (alive) unlisten = stop; else stop(); });
    return () => { alive = false; unlisten?.(); };
  }, [pageId]);

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    void bridgeApi.setActivePage({ pageId }).then(active => {
      if (alive && active.pageId === pageId) setSeen(before => (before?.pageId === pageId ? { ...before, live: active.live } : { pageId, live: active.live, peers: NOBODY }));
    }).catch(() => {});
    return () => {
      alive = false;
      // The core keeps the socket a while in case the page comes back.
      void bridgeApi.setActivePage({ pageId: null }).catch(() => {});
    };
  }, [pageId, visible]);

  const cursor = useCallback((at: PageCursor) => {
    if (visible) void bridgeApi.setActivePage({ pageId, cursor: at }).catch(() => {});
  }, [pageId, visible]);

  return { live: current?.live ?? "off", peers: current?.peers ?? NOBODY, cursor };
}
