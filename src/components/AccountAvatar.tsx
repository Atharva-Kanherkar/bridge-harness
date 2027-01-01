import { useState } from "react";
import { cn } from "@/lib/utils";

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase() || "?";
}

/** A person's picture, or their initials when there is none or it does not load. */
export function AccountAvatar({ name, url, className }: { name: string; url?: string | null; className?: string }) {
  const [brokenUrl, setBrokenUrl] = useState<string>();
  return url && url !== brokenUrl
    ? <img src={url} alt="" referrerPolicy="no-referrer" onError={() => setBrokenUrl(url)} className={cn("size-7 shrink-0 rounded-full object-cover", className)} />
    : <span aria-hidden="true" className={cn("flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-meta font-medium text-muted-foreground", className)}>{initials(name)}</span>;
}
