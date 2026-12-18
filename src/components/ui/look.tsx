import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";

export type Look = "app" | "chat";

const LookContext = createContext<Look>("app");

export function useLook(): Look {
  return useContext(LookContext);
}

export function LookProvider({ look, children }: { look: Look; children: ReactNode }) {
  return <LookContext.Provider value={look}>{children}</LookContext.Provider>;
}

export function WindowLook({ look, children }: { look: Look; children: ReactNode }) {
  useLayoutEffect(() => {
    document.body.dataset.look = look;
    return () => { delete document.body.dataset.look; };
  }, [look]);
  return <LookProvider look={look}>{children}</LookProvider>;
}
