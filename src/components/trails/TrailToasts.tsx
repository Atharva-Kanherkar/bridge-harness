
import type { TrailMemberAdded } from "@/trails";
import { APP_GLYPHS } from "@/apps/registry";
import { ToastCard, ToastGroup, ToastOverflow, TOASTS_SHOWN } from "../ToastCard";
import { Button } from "@/components/ui/button";

// "Added to a trail": one card per automatic addition the core announced.
// Undo takes the record off the trail, which the core remembers, so the
// sweep never puts it back.

export const TRAIL_TOAST_TTL_MS = 12_000;

/** `chats` is how many chats a trail that was just made holds. */
export type TrailToast = { key: string; added: TrailMemberAdded; chats?: number };

export function trailToastKey(added: TrailMemberAdded): string {
  return added.newTrail ? `${added.trailId}|new` : `${added.trailId}|${added.member.kind}|${added.member.ref}`;
}

/** One card per addition, except that a trail just made is one card. */
export function trailToastsFor(added: readonly TrailMemberAdded[]): TrailToast[] {
  const toasts = new Map<string, TrailToast>();
  for (const item of added) {
    const key = trailToastKey(item);
    const known = toasts.get(key);
    if (known?.chats) known.chats += 1;
    else if (!known) toasts.set(key, item.newTrail ? { key, added: item, chats: 1 } : { key, added: item });
  }
  return [...toasts.values()];
}

function words({ added, chats }: TrailToast): { title: string; body: string } {
  if (chats) return { title: "Grouped into a trail", body: `“${added.trailTitle}” holds ${chats} chats now.` };
  return { title: "Added to a trail", body: `${added.label} is now on “${added.trailTitle}”.` };
}

export function TrailToasts({ toasts, onOpen, onUndo, onDismiss }: {
  toasts: TrailToast[];
  onOpen: (toast: TrailToast) => void;
  onUndo: (toast: TrailToast) => void;
  onDismiss: (key: string) => void;
}) {
  if (!toasts.length) return null;
  const shown = toasts.slice(-TOASTS_SHOWN);
  return <ToastGroup>
    {shown.map(toast => <ToastCard
      key={toast.key}
      toastKey={toast.key}
      durationMs={TRAIL_TOAST_TTL_MS}
      onDismiss={onDismiss}
      icon={<APP_GLYPHS.trails size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground" />}
      onOpen={() => onOpen(toast)}
      openLabel={`${words(toast).title}. Open “${toast.added.trailTitle}”`}
      body={<>
        <span className="block text-ui font-medium leading-snug text-foreground">{words(toast).title}</span>
        <span className="mt-0.5 block text-meta leading-relaxed text-muted-foreground">{words(toast).body}</span>
      </>}
      footer={<div className="mt-2 flex items-center gap-3 text-meta font-medium">
        <Button variant="link" size="inline" onClick={() => onOpen(toast)}>Open trail</Button>
        <Button variant="text" size="xs" onClick={() => onUndo(toast)}>Undo</Button>
      </div>}
    />)}
    <ToastOverflow count={toasts.length - shown.length} />
  </ToastGroup>;
}
