import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/** Bridge's type scale (src/index.css). Registered so `cn` treats these as
 * font sizes, not colours, and never drops one next to `text-foreground`. */
export const TYPE_SCALE = ["micro", "caption", "meta", "ui", "body", "message", "heading", "title"] as const;

/** The role radii (src/index.css). Registered so `cn` knows `rounded-chip`
 * replaces `rounded-control`, as it knew `rounded-md` replaced `rounded-lg`. */
export const RADIUS_ROLES = ["control", "chip", "badge", "composer", "bubble", "code-block", "card", "panel", "tile", "float", "float-card", "app", "app-field", "launcher"] as const;

const twMerge = extendTailwindMerge({ extend: { theme: { text: [...TYPE_SCALE], radius: [...RADIUS_ROLES] } } });

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
