import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { useLook } from "@/components/ui/look";

/**
 * An empty, failed or unavailable pane: what it is, why, and the way out.
 *
 * On an app screen the mark sits left of the text and the block hangs from the
 * top of the page, so it reads as content. In chat's narrow panes it is centred.
 * `plain` drops the top space for a pane that sits under other content.
 */
export function PaneState({ icon: Icon, title, children, action, role, plain = false, className }: {
  icon: LucideIcon;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  role?: "status" | "alert";
  plain?: boolean;
  className?: string;
}) {
  if (useLook() === "chat") return <div role={role} className={cn("flex min-h-48 flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center", className)}>
    <span className="grid size-10 shrink-0 place-items-center rounded-tile bg-accent text-muted-foreground"><Icon size={20} strokeWidth={1.6} aria-hidden="true" /></span>
    <div className="max-w-sm"><h2 className="text-body font-semibold text-foreground">{title}</h2>{children && <div className="mt-2 text-ui leading-relaxed text-muted-foreground">{children}</div>}</div>
    {action && <div className="mt-1 flex flex-wrap items-center justify-center gap-2">{action}</div>}
  </div>;
  return <div role={role} className={cn("mx-auto flex w-full max-w-[410px] items-start gap-5 px-2", plain ? "py-12" : "pt-24 pb-12", className)}>
    <Icon size={24} strokeWidth={1.6} aria-hidden="true" className={cn("mt-0.5 shrink-0", role === "alert" ? "text-destructive" : "text-foreground/68")} />
    <div className="min-w-0 flex-1">
      <h2 className="font-display text-heading font-semibold text-foreground">{title}</h2>
      {children && <div className="mt-2 text-ui leading-relaxed text-foreground/70">{children}</div>}
      {action && <div className="mt-5 flex flex-wrap items-center gap-2">{action}</div>}
    </div>
  </div>;
}
