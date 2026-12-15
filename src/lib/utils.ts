import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/** Bridge's type scale (src/index.css). Registered so `cn` treats these as
 * font sizes, not colours, and never drops one next to `text-foreground`. */
export const TYPE_SCALE = ["micro", "caption", "meta", "ui", "body", "message", "heading", "title"] as const;

/** The role radii (src/index.css). Registered so `cn` knows `rounded-chip`
 * replaces `rounded-control`, as it knew `rounded-md` replaced `rounded-lg`. */
export const RADIUS_ROLES = ["control", "chip", "badge", "composer", "bubble", "code-block", "card", "panel", "tile", "float", "float-card", "app", "app-field", "launcher"] as const;

/** The two control heights (src/index.css), so `cn` knows `h-control`
 * replaces `h-9`. */
export const CONTROL_SIZES = ["control", "control-sm"] as const;

/** The page widths (src/index.css), so one page width replaces another. */
export const CONTAINERS = ["conversation", "conversation-frame", "page", "page-wide"] as const;

const twMerge = extendTailwindMerge({ extend: { theme: { text: [...TYPE_SCALE], radius: [...RADIUS_ROLES], spacing: [...CONTROL_SIZES], container: [...CONTAINERS] } } });

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
