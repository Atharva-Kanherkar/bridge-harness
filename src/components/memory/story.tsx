import { createContext, useContext, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Reveal } from "@/components/ui/disclosure";
import { Skeleton } from "@/components/ui/skeleton";
import type { MemoryStory, MemoryStoryChat } from "../../types";
import { count, day } from "./model";

/** Opens a chat, where it is one the person can still open. */
export type ChatNav = { canOpen: (sessionId: string) => boolean; open: (sessionId: string) => void };
export const ChatNavContext = createContext<ChatNav>({ canOpen: () => false, open: () => {} });

/** A chat's name: a link while the chat is still there, else its words. */
export function ChatName({ chat, heading = false }: { chat: Pick<MemoryStoryChat, "sessionId" | "title">; heading?: boolean }) {
  const nav = useContext(ChatNavContext);
  return nav.canOpen(chat.sessionId)
    ? <Button variant="link" size="inline" className="min-w-0 max-w-full shrink" onClick={() => nav.open(chat.sessionId)}><span className={cn("truncate", heading && "font-medium")}>{chat.title}</span></Button>
    : <span className={cn("min-w-0 truncate", !heading && "text-foreground/80")}>{chat.title}</span>;
}

/** What happened to one memory or rule, in order, down a thin line. */
export function Timeline({ label, children }: { label: string; children: ReactNode }) {
  return <ol aria-label={label} className="text-ui leading-relaxed">{children}</ol>;
}

/** One step. Its dot sits on the middle of `title`, and the line runs on to
 *  the next one. */
export function Step({ title, index = 0, last = false, children }: { title: ReactNode; index?: number; last?: boolean; children?: ReactNode }) {
  return <li className="trail-rise relative grid grid-cols-[16px_minmax(0,1fr)] gap-x-3" style={{ "--trail-rise-delay": `${index * 90}ms` } as React.CSSProperties}>
    {!last && <span aria-hidden="true" className="trail-draw absolute top-[calc(0.5lh+7px)] bottom-[calc(-0.5lh+7px)] left-[7.5px] w-px bg-foreground/15" />}
    <span aria-hidden="true" className="flex h-lh items-center justify-center"><span className={cn("size-1.75 rounded-full", last ? "border border-foreground/50" : "bg-foreground/60")} /></span>
    <div className={cn("min-w-0", !last && "pb-4")}>
      <p className="text-foreground/65">{title}</p>
      {children}
    </div>
  </li>;
}

/** The chats a story names before the rest fold away. */
const SHOWN_CHATS = 3;

/** The later chats, newest first, and a way to the rest of those listed. */
export function LaterChats({ story }: { story: Pick<MemoryStory, "chats" | "chatCount"> }) {
  const [all, setAll] = useState(false);
  const line = (chat: MemoryStoryChat) => <li key={chat.sessionId} className="flex min-w-0 items-baseline gap-2">
    <ChatName chat={chat} />
    <span className="shrink-0 text-meta text-foreground/65">{day(chat.at)}</span>
  </li>;
  const rest = story.chats.slice(SHOWN_CHATS);
  const unlisted = story.chatCount - story.chats.length;
  return <>
    <ul aria-label="Chats that knew it">{story.chats.slice(0, SHOWN_CHATS).map(line)}</ul>
    {rest.length > 0
      ? <>
        <Reveal open={all}>
          <ul aria-label="More chats that knew it">{rest.map(line)}</ul>
          {unlisted > 0 && <p className="text-foreground/65">and {count(unlisted, "older chat")}</p>}
        </Reveal>
        <Button variant="link" size="inline" aria-expanded={all} onClick={() => setAll(shown => !shown)}>{all ? "Show fewer" : `and ${(story.chatCount - SHOWN_CHATS).toLocaleString()} more`}</Button>
      </>
      : unlisted > 0 && <p className="text-foreground/65">and {count(unlisted, "more chat")}</p>}
  </>;
}

/** The two steps' shape while a story is read. */
export function StorySkeleton() {
  return <div role="status" aria-label="Loading where this came from" className="space-y-4 text-ui leading-relaxed">
    {[0, 1].map(step => <div key={step} className="grid grid-cols-[16px_minmax(0,1fr)] gap-x-3">
      <span className="flex h-lh items-center justify-center"><Skeleton className="size-1.75 rounded-full" /></span>
      <span className="flex flex-col gap-2.5 pt-1.5"><Skeleton index={step} className="w-1/4" /><Skeleton index={step} className="w-1/2" /></span>
    </div>)}
  </div>;
}
