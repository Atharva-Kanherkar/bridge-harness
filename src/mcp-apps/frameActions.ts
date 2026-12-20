import { createContext } from "react";

export interface FrameActions {
  ask?: (text: string) => void;
  open?: (url: string) => void;
}

export const FrameActionsContext = createContext<FrameActions | null>(null);
