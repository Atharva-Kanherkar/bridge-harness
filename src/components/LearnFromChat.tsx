import { useEffect, useState } from "react";
import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { SkeletonRows } from "@/components/ui/skeleton";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { ChatLearning, MemoryRecord } from "../protocol/generated/protocol";
import type { Session } from "../types";
import { byRecency, chatName } from "./sidebarChats";

// Reading one chat for memory and taste because the person asked, and what it
// taught. The reading runs in the background service: closing the window
// leaves it running, and what it finds is under Memory either way.

export type LearnChat = { id: string; title: string };

const POLL_MS = 1_000;
const RETRY_MS = 3_000;
const LISTED_CHATS = 30;

/** Bridge learns from the person's own chats: never a private one, never an agent's. */
export function canLearnFrom(chat: Pick<Session, "kind" | "incognito" | "parentSessionId">): boolean {
  return !chat.incognito && !chat.parentSessionId && (!chat.kind || chat.kind === "direct" || chat.kind === "orchestrator");
}

/** Every chat that can be read, newest first. */
export function learnableChats(sessions: readonly Session[]): LearnChat[] {
  return sessions.filter(canLearnFrom).sort(byRecency).map(chat => ({ id: chat.id, title: chatName(chat) }));
}

const count = (total: number, one: string, many: string) => `${total} ${total === 1 ? one : many}`;

function Learned({ record, said, busy, onApprove, onRemove }: { record: MemoryRecord; said?: string | null; busy: boolean; onApprove: () => void; onRemove: () => void }) {
  const waiting = record.status === "proposed";
  return <li data-learned={record.id} className="flex items-start gap-3 py-2.5">
    <div className="min-w-0 flex-1">
      <p className="text-ui leading-relaxed text-foreground">{record.body}</p>
      {said && <p className="mt-0.5 text-meta text-muted-foreground">You said <q>{said}</q></p>}
      {waiting && <p className="mt-0.5 text-meta text-warning">Waiting for you</p>}
      {record.status === "paused" && <p className="mt-0.5 text-meta text-muted-foreground">Paused by you</p>}
    </div>
    {waiting && <Button variant="outline" size="compact" disabled={busy} onClick={onApprove}>Approve</Button>}
    <Button variant="ghost" size="compact" disabled={busy} onClick={onRemove}>Remove</Button>
  </li>;
}

/** One reading, from the click to what it learned. */
function Reading({ chat }: { chat: LearnChat }) {
  const [learning, setLearning] = useState<ChatLearning>();
  const [failure, setFailure] = useState<string>();
  const [unheard, setUnheard] = useState(false);
  const [asked, setAsked] = useState<{ restOf?: string }>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = (next: ChatLearning) => {
      if (!live) return;
      setLearning(next);
      setUnheard(false);
      if (next.status === "reading") check(next.runId, POLL_MS);
    };
    // One lost answer says nothing about the reading: keep asking about that
    // run, since starting another would pay for the chat again.
    const check = (runId: string, wait: number) => {
      timer = setTimeout(() => {
        bridgeApi.getChatLearning(runId).then(show, () => {
          if (!live) return;
          setUnheard(true);
          check(runId, RETRY_MS);
        });
      }, wait);
    };
    const fail = (cause: unknown) => { if (live) setFailure(friendlyError(cause, "Couldn't read this chat.")); };
    bridgeApi.learnFromChat(chat.id, asked.restOf).then(show, fail);
    return () => { live = false; clearTimeout(timer); };
  }, [chat.id, asked]);

  const ask = (restOf?: string) => { setLearning(undefined); setFailure(undefined); setUnheard(false); setAsked({ restOf }); };
  const decide = async (record: MemoryRecord, keep: boolean) => {
    setBusy(true);
    setFailure(undefined);
    try {
      if (record.status !== "proposed") await bridgeApi.deleteMemoryRecord(record.id);
      else {
        const result = await bridgeApi.reviewMemoryRecords(keep ? [record.id] : [], keep ? [] : [record.id], record.scopeKey);
        if (result.refused.length) throw new Error(result.refused[0].reason);
      }
      const settle = (item: MemoryRecord) => item.id !== record.id ? [item] : keep ? [{ ...item, status: "active" }] : [];
      setLearning(current => current && {
        ...current,
        rules: current.rules.flatMap(rule => settle(rule.record).map(next => ({ ...rule, record: next }))),
        memories: current.memories.flatMap(settle),
      });
    } catch (cause) {
      setFailure(friendlyError(cause, keep ? "Couldn't approve that." : "Couldn't remove that."));
    } finally {
      setBusy(false);
    }
  };

  if (learning?.status === "failed" || (failure && !learning)) return <div className="space-y-3">
    <p role="alert" className="text-ui text-destructive">{failure ?? friendlyError(learning?.failure, "Couldn't read this chat.")}</p>
    <Button variant="outline" onClick={() => ask(asked.restOf)}>Try again</Button>
  </div>;
  if (!learning || learning.status === "reading") return <div role="status" className="space-y-3">
    <p className="text-ui text-muted-foreground">Reading the chat. You can close this window; what it learns is saved in Memory.</p>
    {unheard && <p role="alert" className="text-meta text-destructive">Couldn't check on this reading. It may still be running; trying again.</p>}
    <SkeletonRows label="Reading the chat" rows={2} framed={false} />
  </div>;

  const list = (name: string, items: { record: MemoryRecord; said?: string | null }[]) => items.length > 0 && <section>
    <h3 className="text-meta font-medium text-muted-foreground">{name} <span className="tabular-nums">{items.length}</span></h3>
    <ul aria-label={name} className="divide-y divide-foreground/8">
      {items.map(item => <Learned key={item.record.id} record={item.record} said={item.said} busy={busy}
        onApprove={() => void decide(item.record, true)} onRemove={() => void decide(item.record, false)} />)}
    </ul>
  </section>;
  const nothing = learning.rules.length + learning.memories.length === 0;
  return <div className="space-y-4">
    {list("Rules", learning.rules)}
    {list("Memories", learning.memories.map(record => ({ record })))}
    {nothing && <p className="text-ui text-foreground">Nothing new to learn here.</p>}
    {learning.alreadyKnown > 0 && <p className="text-meta text-muted-foreground">{count(learning.alreadyKnown, "thing it found was", "things it found were")} already known.</p>}
    {learning.more && <div className="flex items-center gap-3">
      <p className="flex-1 text-meta text-muted-foreground">This was the first part of a long chat.</p>
      <Button variant="outline" size="compact" onClick={() => ask(learning.runId)}>Read the rest</Button>
    </div>}
    {failure && <p role="alert" className="text-meta text-destructive">{failure}</p>}
  </div>;
}

function Picker({ chats, onPick }: { chats: readonly LearnChat[]; onPick: (chat: LearnChat) => void }) {
  const [query, setQuery] = useState("");
  const wanted = query.trim().toLowerCase();
  const found = chats.filter(chat => chat.title.toLowerCase().includes(wanted)).slice(0, LISTED_CHATS);
  return <div className="space-y-2">
    <InputGroup>
      <InputGroupAddon><Search size={14} aria-hidden="true" /></InputGroupAddon>
      <InputGroupInput aria-label="Search chats" placeholder="Search chats" value={query} onChange={event => setQuery(event.currentTarget.value)} />
    </InputGroup>
    {found.length === 0
      ? <p className="py-6 text-center text-meta text-faint">{wanted ? "No chat matches that." : "No chats to read yet."}</p>
      : <ul aria-label="Chats to learn from" className="max-h-80 divide-y divide-foreground/8 overflow-y-auto">
          {found.map(chat => <li key={chat.id} className="flex items-center gap-3 py-1.5">
            <span className="min-w-0 flex-1 truncate text-ui text-foreground">{chat.title}</span>
            <Button variant="outline" size="compact" aria-label={`Learn from ${chat.title}`} onClick={() => onPick(chat)}>Learn</Button>
          </li>)}
        </ul>}
  </div>;
}

/** Reads `chat` as soon as it opens, or lets the person pick one of `chats`. */
export function LearnFromChatDialog({ chat, chats = [], onClose }: { chat?: LearnChat; chats?: readonly LearnChat[]; onClose: () => void }) {
  const [picked, setPicked] = useState(chat);
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent aria-label="Learn from a chat" className="max-w-lg" showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>{picked ? "Learn from this chat" : "Learn from a chat"}</DialogTitle>
        <DialogDescription>{picked ? picked.title : "Bridge reads the chat now and saves your corrections as rules, and what is worth remembering as memories."}</DialogDescription>
      </DialogHeader>
      <div className="max-h-[60vh] overflow-y-auto px-6 pb-2">
        {picked ? <Reading key={picked.id} chat={picked} /> : <Picker chats={chats} onPick={setPicked} />}
      </div>
      <DialogFooter variant="bare" className="items-center">
        {picked && !chat && <Button variant="ghost" onClick={() => setPicked(undefined)}>Pick another chat</Button>}
        <Button variant={picked ? "default" : "ghost"} onClick={onClose}>{picked ? "Close" : "Cancel"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
