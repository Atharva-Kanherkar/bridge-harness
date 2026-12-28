import { useCallback, useSyncExternalStore } from "react";
import { PencilLine, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { NEW_CHAT_DRAFT, type ComposerDraft, type ComposerDrafts } from "../composerDrafts";

export interface NewChatDraftEntry {
  drafts: ComposerDrafts;
  onOpen: () => void;
  onDiscard: () => void;
}

const PREVIEW_LENGTH = 120;

function preview({ text, attachments }: ComposerDraft): string {
  const words = text.slice(0, PREVIEW_LENGTH * 2).replace(/\s+/g, " ").trim().slice(0, PREVIEW_LENGTH);
  return words || (attachments.length === 1 ? "1 image" : `${attachments.length} images`);
}

/** The new chat a person typed in and left: it has no chat row yet to carry the mark. */
export function SidebarNewChatDraft({ drafts, onOpen, onDiscard }: NewChatDraftEntry) {
  const draft = useSyncExternalStore(drafts.subscribe, useCallback(() => drafts.peek(NEW_CHAT_DRAFT), [drafts]));
  return (
    <div className="group/draft relative mb-2 rounded-md bg-foreground/3 transition-colors hover:bg-accent dark:bg-foreground/4 dark:hover:bg-accent" data-sidebar-new-chat-draft="">
      <RowButton size="bare" tone="plain" onClick={onOpen} className="h-11">
        <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 pl-2 pr-8">
          <span className="truncate text-ui leading-4 text-foreground">{preview(draft)}</span>
          <span className="flex items-center gap-1.5 text-caption leading-3.5 text-muted-foreground">
            <PencilLine size={11} strokeWidth={1.7} className="shrink-0" aria-hidden="true" />
            Unsent draft
          </span>
        </span>
      </RowButton>
      <span className="absolute right-1 top-1/2 flex -translate-y-1/2 opacity-0 transition-opacity has-focus-visible:opacity-100 group-hover/draft:opacity-100">
        <Button variant="ghost" size="icon-compact" onClick={onDiscard} tooltip="Discard draft" aria-label="Discard draft">
          <X strokeWidth={1.7} aria-hidden="true" />
        </Button>
      </span>
    </div>
  );
}
