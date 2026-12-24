import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";

/**
 * Which of Bridge's two looks a control wears.
 *
 * `app` is the standard: 29px controls with 4px corners (docs/design/design-system.md).
 * `chat` is the chat screen's own, which is pinned as it was. It is a React
 * context rather than a CSS scope because a menu or dialog lands on `<body>`
 * but belongs to the screen that opened it.
 *
 * To move chat onto the standard, make `windowLook` (src/classicLook.ts) return "app".
 */
export type Look = "app" | "chat";

const LookContext = createContext<Look>("app");

export function useLook(): Look {
  return useContext(LookContext);
}

/** Sets the look for part of a screen. Draws nothing: put `data-look` on the
 *  element that should carry the matching corner tokens. */
export function LookProvider({ look, children }: { look: Look; children: ReactNode }) {
  return <LookContext.Provider value={look}>{children}</LookContext.Provider>;
}

/** Which drawing of the parts a window uses: the shipped one, or the proposal
 *  shown at `?preview=design-system-next`. Independent of the look. */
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

/** The window's look. Also marks `<body>`, so a portalled layer reads the same
 *  corner tokens as the screen under it. */
export function WindowLook({ look, children }: { look: Look; children: ReactNode }) {
  useLayoutEffect(() => {
    document.body.dataset.look = look;
    return () => { delete document.body.dataset.look; };
  }, [look]);
  return <LookProvider look={look}>{children}</LookProvider>;
}
