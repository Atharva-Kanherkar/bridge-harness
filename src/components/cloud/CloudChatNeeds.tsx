import { ChatNeeds } from "./ChatNeeds";
import { hasNeeds, useCloudChat } from "./useCloudChat";

/** What a cloud chat's agent waits for, above the composer. It is there while
 *  the chat works, and gone once everything is answered. A setup asks in its own card. */
export function CloudChatNeeds({ sessionId, sessionStatus }: { sessionId: string; sessionStatus: string }) {
  const busy = sessionStatus === "working" || sessionStatus === "waiting";
  const { chat, take } = useCloudChat(sessionId, busy);
  if (!busy || !hasNeeds(chat) || chat.steps) return null;
  return <div data-own-look="" className="mx-auto mb-1 max-w-conversation-frame px-4 sm:px-8">
    <section aria-label="The agent needs you" className="max-h-[min(60vh,560px)] overflow-y-auto rounded-panel border border-border bg-card px-4 py-3.5">
      <ChatNeeds sessionId={sessionId} chat={chat} onChange={take} />
    </section>
  </div>;
}
