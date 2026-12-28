import { Reply, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { replyPreview, type ReplyTarget } from "@/replyTo";

/**
 * What the composer answers, attached to the top of its frame like the work
 * shelf: one row per reply or cited passage, in the order they were chosen.
 * Each row reads "Replying to" and how the message starts, which jumps back to
 * it, and ✕ lets that one go. Past four rows the list scrolls, so it never
 * pushes the composer off screen. Modeled on T3 Code's reply banner.
 */
export function ComposerReplyBanner({ targets, notice, onCancel, onReveal }: {
  targets: readonly ReplyTarget[];
  /** Why the last Cite text added nothing, shown under the rows. */
  notice?: string;
  onCancel?: (index: number) => void;
  /** Scroll to the message a row answers; only rows with an entry offer it. */
  onReveal?: (entryId: string) => void;
}) {
  return <div data-composer-reply className="max-h-36 shrink-0 overflow-y-auto border-b border-border">
    {targets.map((target, index) => <ComposerReplyRow
      key={`${target.entryId ?? ""}:${target.cited ? "cite" : "reply"}:${target.excerpt}`}
      target={target}
      onCancel={onCancel ? () => onCancel(index) : undefined}
      onReveal={onReveal && target.entryId ? () => onReveal(target.entryId!) : undefined}
    />)}
    {notice && <p role="status" className="px-3 pb-2 text-meta text-muted-foreground">{notice}</p>}
  </div>;
}

function ComposerReplyRow({ target, onCancel, onReveal }: { target: ReplyTarget; onCancel?: () => void; onReveal?: () => void }) {
  const preview = replyPreview(target);
  const cancel = target.cited ? "Remove citation" : "Cancel reply";
  return <div data-composer-reply-row className="flex h-9 items-center gap-2 pl-3 pr-1.5 text-meta text-muted-foreground">
    <Reply size={13} className="shrink-0" aria-hidden="true" />
    <span className="shrink-0 font-medium text-foreground">Replying to</span>
    {onReveal
      ? <RowButton size="bare" tone="plain" shape="rounded" className="min-w-0 flex-1" onClick={onReveal} aria-label={`Go to the message this replies to: ${preview}`}>
        <span className="min-w-0 truncate text-meta">{preview}</span>
      </RowButton>
      : <span className="min-w-0 flex-1 truncate">{preview}</span>}
    {onCancel && <Button variant="ghost" size="icon-compact" aria-label={cancel} tooltip={cancel} onClick={onCancel}><X aria-hidden="true" /></Button>}
  </div>;
}

/**
 * The message or passage a sent message replies to, at the top of its bubble: how it
 * starts, two lines at most. Clicking it scrolls to the original and
 * highlights it. Modeled on T3 Code's `ResponseReplyCard`.
 */
export function ReplyQuoteCard({ target, onReveal }: { target: ReplyTarget; onReveal?: (entryId: string) => void }) {
  const preview = replyPreview(target);
  const body = <span className="block min-w-0 whitespace-normal rounded-lg bg-foreground/5 px-2.5 py-1.5 text-left text-meta text-muted-foreground transition-colors group-hover/reply:bg-foreground/10">
    <span className="mb-0.5 flex items-center gap-1 text-caption font-medium text-foreground/80">
      <Reply size={12} className="shrink-0" aria-hidden="true" />
      Replying to
    </span>
    <span className="line-clamp-2 break-words">{preview}</span>
  </span>;
  const entryId = target.entryId;
  if (!entryId || !onReveal) return <div data-reply-card className="mb-2">{body}</div>;
  return <RowButton
    data-reply-card
    size="bare"
    tone="plain"
    shape="card"
    className="group/reply mb-2"
    aria-label={`Go to the message this replies to: ${preview}`}
    onClick={() => onReveal(entryId)}
  >{body}</RowButton>;
}
