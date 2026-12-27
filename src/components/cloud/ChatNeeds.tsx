import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cloudChat, type ChatView, type CloudRequest } from "../../cloudProjects";
import { openInSystemBrowser } from "../../externalLinks";
import { Needs } from "./Needs";
import { useAction } from "./useAction";

/** What a cloud chat waits for: the sign-in to Claude, keys and websites. */
export function ChatNeeds({ sessionId, chat, onChange }: { sessionId: string; chat: ChatView; onChange: (chat: ChatView) => void }) {
  const { busy, error, act } = useAction(onChange);
  return <div className="space-y-6">
    {error && <p role="alert" className="text-meta text-destructive">{error}</p>}
    {chat.phase === "signin" && <ClaudeSignIn link={chat.claudeLink} busy={busy} onSignIn={code => act(() => cloudChat.signInToClaude(sessionId, code))} />}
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

function ClaudeSignIn({ link, busy, onSignIn }: { link: string | null; busy: boolean; onSignIn: (code?: string) => Promise<boolean> }) {
  const [code, setCode] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (code.trim() && await onSignIn(code)) setCode("");
  }
  return <form aria-label="Sign in to Claude" className="space-y-3" onSubmit={event => void submit(event)}>
    <div>
      <p className="text-ui font-medium text-foreground">Sign in to Claude</p>
      <p className="mt-1 text-meta leading-relaxed text-foreground/65">The agent works on your own Claude plan. Open the page, approve, and paste the code it shows. You do this once, for all your cloud chats.</p>
    </div>
    <div className="flex flex-wrap gap-1.5">
      <Button variant={code ? "outline" : "default"} disabled={!link || busy} onClick={() => link && void openInSystemBrowser(link)}>Open Claude</Button>
      <Button variant="ghost" disabled={busy} onClick={() => void onSignIn()}>New link</Button>
    </div>
    <div className="flex max-w-lg gap-1.5">
      <Input value={code} onChange={event => setCode(event.currentTarget.value)} aria-label="Code from Claude" placeholder="Code from Claude" autoComplete="off" spellCheck={false} mono />
      <Button type="submit" loading={busy} disabled={busy || !code.trim()}>Continue</Button>
    </div>
  </form>;
}
