import type { Look } from "@/components/ui/look";

export const FIELD_BOX =
  "border border-foreground/14 bg-foreground/3 text-ui text-foreground transition-[border-color,background-color,box-shadow] duration-150";

export function fieldBox(look: Look, app: string, chat: string): string {
  return look === "chat" ? chat : `${FIELD_BOX} ${app}`;
}
