import type { Look } from "@/components/ui/look";

/**
 * The box around a text field, a select or a field with an adornment. Outside
 * chat it is the button standard's outline at rest: a hairline, a faint fill,
 * 4px corners (docs/design/design-system.md). Chat keeps the raised field it
 * had, so each primitive passes its own chat string.
 */
export const FIELD_BOX =
  "border border-foreground/14 bg-foreground/3 text-ui text-foreground transition-[border-color,background-color,box-shadow] duration-150";

/** The box for a look: the standard's, or the chat string the caller had. */
export function fieldBox(look: Look, app: string, chat: string): string {
  return look === "chat" ? chat : `${FIELD_BOX} ${app}`;
}
