import { createContext } from "react";

/** What a frame in the transcript may ask the host to do. */
export interface FrameActions {
  /** A follow-up for the person. Fills the composer; never sends. */
  ask?: (text: string) => void;
  /** A web link the reader clicked inside a frame, opened outside Bridge. */
  open?: (url: string) => void;
}

/** The transcript's frame actions, for HTML renders and personal app cards. */
export const FrameActionsContext = createContext<FrameActions | null>(null);
