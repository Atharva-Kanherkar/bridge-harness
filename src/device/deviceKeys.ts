const DEVICE_KEYS: Record<string, string> = {
  Enter: "enter", Tab: "tab", Backspace: "backspace", Delete: "forward_delete",
  ArrowUp: "dpad_up", ArrowDown: "dpad_down", ArrowLeft: "dpad_left", ArrowRight: "dpad_right",
  Home: "move_home", End: "move_end", PageUp: "page_up", PageDown: "page_down",
};

export type DeviceInput =
  | { type: "touch"; phase: "begin" | "move" | "end"; x: number; y: number }
  | { type: "press"; name: string }
  | { type: "text"; text: string }
  | { type: "rotate" };

type Key = { key: string; metaKey: boolean; ctrlKey: boolean; isComposing: boolean; keyCode: number };

export function keyInput(event: Key): DeviceInput | null {
  if (event.metaKey || event.ctrlKey || event.isComposing || event.keyCode === 229) return null;
  const name = DEVICE_KEYS[event.key];
  if (name) return { type: "press", name };
  return [...event.key].length === 1 ? { type: "text", text: event.key } : null;
}
