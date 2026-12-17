import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Plus, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover";
import { RowButton } from "@/components/ui/row";
import type { Session } from "../../types";
import { HarnessMark } from "../harnessMarks";
import { chatListTime, chatName, chatTimestamp, filterChats } from "../sidebarChats";

/** Rows drawn at once. People keep hundreds of chats; search reaches the rest. */
export const MAX_ADD_CHAT_ROWS = 50;

type AddChatProps = {
  /** The chats that can be added, newest first. */
  chats: readonly Session[];
  projectOf: (id: string) => string | null;
  now: number;
  onAdd: (id: string) => void;
};

/** Puts a chat on the board without a drag, whether or not it is running. */
export function AddChatMenu({ onAdd, ...list }: AddChatProps) {
  const [open, setOpen] = useState(false);
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger render={<Button variant="outline" />}><Plus aria-hidden="true" />Add chat</PopoverTrigger>
    <PopoverPopup align="end" sideOffset={11} aria-label="Add a chat to the board" className="w-88">
      <ChatPicker {...list} onAdd={id => { setOpen(false); onAdd(id); }} />
    </PopoverPopup>
  </Popover>;
}

function ChatPicker({ chats, projectOf, now, onAdd }: AddChatProps) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLowerCase();
  const named = new Set(filterChats([...chats], { query }));
  const matches = chats.filter(chat => named.has(chat) || projectOf(chat.id)?.toLowerCase().includes(needle));
  const shown = matches.slice(0, MAX_ADD_CHAT_ROWS);
  // A chat can leave the list while it is open, so the choice is clamped.
  const current = Math.min(active, shown.length - 1);
  const optionId = (index: number) => `${listId}-${index}`;
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [current]);

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !shown.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive((current + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      onAdd(shown[current].id);
    }
  }

  if (!chats.length) return <p role="status" className="text-ui text-foreground/70">There are no other chats to add.</p>;
  return <>
    <InputGroup>
      <InputGroupAddon><Search strokeWidth={1.6} aria-hidden="true" /></InputGroupAddon>
      <InputGroupInput role="combobox" aria-label="Search chats to add" placeholder="Search chats" aria-autocomplete="list" aria-expanded={shown.length > 0} aria-controls={listId}
        aria-activedescendant={shown.length ? optionId(current) : undefined}
        value={query} onChange={event => { setQuery(event.target.value); setActive(0); }} onKeyDown={onKeyDown} />
    </InputGroup>
    <div ref={list} id={listId} role="listbox" aria-label="Chats" className="-mx-2 mt-2 max-h-80 overflow-y-auto">
      {shown.map((chat, index) => {
        const project = projectOf(chat.id);
        const age = chatListTime(chatTimestamp(chat), now);
        return <RowButton key={chat.id} id={optionId(index)} role="option" tabIndex={-1} shape="app" data-add-chat={chat.id} aria-selected={index === current}
          // Moving, not entering: rows that scroll under a still pointer must not take the choice from the keyboard.
          onMouseMove={() => setActive(index)} onClick={() => onAdd(chat.id)}>
          <HarnessMark harness={chat.harness} size={13} />
          <span className="min-w-0 flex-1 truncate">{chatName(chat)}</span>
          {project && <span className="max-w-28 shrink-0 truncate text-meta text-foreground/65">{project}</span>}
          {age && <span className="w-7 shrink-0 text-right text-meta text-foreground/65 tabular-nums">{age}</span>}
        </RowButton>;
      })}
    </div>
    {!shown.length && <p role="status" className="text-ui text-foreground/70">No chats match “{query.trim()}”.</p>}
    {matches.length > shown.length && <p className="mt-2 text-meta text-foreground/65">Showing the newest {MAX_ADD_CHAT_ROWS} of {matches.length}. Search to find the rest.</p>}
  </>;
}
