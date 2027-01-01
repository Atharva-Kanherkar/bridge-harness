import type { ReactNode } from "react";
import { Check, X, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Where a request is drawn: in the chat, in the card at the message box, or in the chat while that card holds it. */
export type ApprovalPlace = "chat" | "box" | "below";

/** The card at the message box has the frame already; a row inside it brings none. */
export function approvalFrame(place: ApprovalPlace): string {
  return place === "box" ? "min-w-0" : "overflow-hidden rounded-card border border-border-card bg-card shadow-float";
}

/** What the chat keeps where the agent asked, while the request itself waits at the message box. */
export function WaitingBelow({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return <div data-approval-below="" className="flex min-w-0 items-center gap-2 text-meta text-muted-foreground">
    <Icon size={13} className="shrink-0" aria-hidden="true" />
    <span className="min-w-0 break-words">{children} · waiting for you below</span>
  </div>;
}

/** What became of a request answered at the message box, in one line. */
export function ApprovalReceipt({ approved, title, href, children }: { approved: boolean; title: string; href?: string; children: ReactNode }) {
  const Icon = approved ? Check : X;
  return <div role="status" data-approval-receipt="" className="flex min-w-0 items-center gap-2 px-4 py-2.5 text-meta text-muted-foreground sm:px-5">
    <Icon size={13} className="shrink-0" aria-hidden="true" />
    <span className="min-w-0 flex-1 break-words"><span className="text-foreground">{title}</span>: {children}</span>
    {href && approved && <Button variant="link" size="inline" render={<a href={href} data-note-link="" />}>Open page</Button>}
  </div>;
}
