import { useState } from "react";
import { CLOUD_AGENTS } from "../../../shared/cloud-projects/agents";
import { cloudChat, type ChatView, type CloudRequest } from "../../cloudProjects";
import { AgentSignIn } from "./AgentSignIn";
import { Needs } from "./Needs";
import { useAction } from "./useAction";

/** What a cloud chat waits for: the sign-in of its agent, keys and websites. */
export function ChatNeeds({ sessionId, chat, onChange }: { sessionId: string; chat: ChatView; onChange: (chat: ChatView) => void }) {
  const { busy, error, act } = useAction(onChange);
  // The chat notices a sign-in a few seconds after it was kept.
  const [signedIn, setSignedIn] = useState(false);
  const agent = chat.phase === "signin" ? chat.signIn : null;
  return <div className="space-y-6">
    {error && <p role="alert" className="text-meta text-destructive">{error}</p>}
    {agent && (signedIn ? <p role="status" className="text-ui text-foreground/70">Signed in. The agent goes on in a moment.</p> : <section aria-label={`Sign in to ${CLOUD_AGENTS[agent].name}`} className="space-y-3">
      <div>
        <p className="text-ui font-medium text-foreground">Sign in to {CLOUD_AGENTS[agent].name}</p>
        <p className="mt-1 text-meta leading-relaxed text-foreground/65">Once, for all your cloud chats.</p>
      </div>
      <AgentSignIn key={agent} agent={agent} onSignedIn={() => { setSignedIn(true); void act(() => cloudChat.read(sessionId)); }} />
    </section>)}
    {chat.requests.length > 0 && <Needs requests={chat.requests} busy={busy}
      onKeys={values => act(() => cloudChat.setKeys(sessionId, values))}
      onAnswer={(requests, allow) => void act(() => answerAll(sessionId, requests, allow))} />}
  </div>;
}

async function answerAll(sessionId: string, requests: readonly CloudRequest[], allow: boolean): Promise<ChatView> {
  let view: ChatView | undefined;
  for (const request of requests) view = await cloudChat.answer(sessionId, request.id, allow);
  return view ?? cloudChat.read(sessionId);
}
