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

/** The window's look. Also marks `<body>`, so a portalled layer reads the same
 *  corner tokens as the screen under it. */
export function WindowLook({ look, children }: { look: Look; children: ReactNode }) {
  useLayoutEffect(() => {
    document.body.dataset.look = look;
    return () => { delete document.body.dataset.look; };
  }, [look]);
  return <LookProvider look={look}>{children}</LookProvider>;
}
