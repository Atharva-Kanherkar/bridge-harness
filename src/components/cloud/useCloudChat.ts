import { useCallback, useEffect, useRef, useState } from "react";
import { cloudChat, type ChatView } from "../../cloudProjects";

const LOOK_MS = 3_000;

/** What a cloud chat waits for, asked again every few seconds while `busy`. */
export function useCloudChat(sessionId: string | undefined, busy: boolean): { chat: ChatView | null; take: (chat: ChatView) => void } {
  const [chat, setChat] = useState<ChatView | null>(null);
  // Counts the person's answers, so a look that began before one does not bring the old state back.
  const answers = useRef(0);

  useEffect(() => {
    if (!busy || !sessionId) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      const before = answers.current;
      // A chat the server does not know yet, or cannot be asked about now, is asked about again.
      const view = await cloudChat.read(sessionId).catch(() => null);
      if (!live) return;
      if (view && before === answers.current) setChat(view);
      timer = setTimeout(() => void look(), LOOK_MS);
    };
    void look();
    return () => { live = false; clearTimeout(timer); };
  }, [sessionId, busy]);

  const take = useCallback((view: ChatView) => { answers.current++; setChat(view); }, []);
  return { chat, take };
}

/** Whether there is something for the person to fill in. */
export const hasNeeds = (chat: ChatView | null): chat is ChatView => chat !== null && (chat.phase === "signin" || chat.requests.length > 0);
