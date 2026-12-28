import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";

/** Which drawing of the parts a window uses: the shipped one, or the proposal
 *  shown at `?preview=design-system-next`. */
export type Kit = "current" | "next";

const KitContext = createContext<Kit>("current");

export function useKit(): Kit {
  return useContext(KitContext);
}

/** Marks `<html>` rather than `<body>`, so the tokens index.css re-declares
 *  resolve for the page and every portalled layer alike. */
export function WindowKit({ kit, children }: { kit: Kit; children: ReactNode }) {
  useLayoutEffect(() => {
    if (kit === "current") return;
    document.documentElement.dataset.kit = kit;
    return () => { delete document.documentElement.dataset.kit; };
  }, [kit]);
  return <KitContext.Provider value={kit}>{children}</KitContext.Provider>;
}
