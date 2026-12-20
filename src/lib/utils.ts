import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

export const TYPE_SCALE = ["micro", "caption", "meta", "ui", "body", "message", "heading", "title"] as const;

export const RADIUS_ROLES = ["control", "chip", "badge", "composer", "bubble", "code-block", "card", "panel", "tile", "float", "float-card", "app", "app-field", "launcher"] as const;

export const CONTROL_SIZES = ["control", "control-sm"] as const;

export const CONTAINERS = ["conversation", "conversation-frame", "page", "page-wide"] as const;

const twMerge = extendTailwindMerge({ extend: { theme: { text: [...TYPE_SCALE], radius: [...RADIUS_ROLES], spacing: [...CONTROL_SIZES], container: [...CONTAINERS] } } });

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
