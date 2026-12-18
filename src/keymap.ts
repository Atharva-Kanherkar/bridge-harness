import { formatShortcut } from "./lib/platform";

export type CommandId =
  | "new-chat"
  | "new-project"
  | "interrupt-turn"
  | "open-launcher"
  | "open-recall"
  | "jump-to-chat"
  | "next-chat"
  | "previous-chat"
  | "open-projects"
  | "open-notes"
  | "capture-note"
  | "toggle-notes-list"
  | "open-settings"
  | "toggle-sidebar"
  | "toggle-fullscreen"
  | "toggle-dock"
  | "open-dock-pane"
  | "expand-dock"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset"
  | "show-shortcuts";

export type MenuSubmenu = "Bridge" | "File" | "View" | "Go" | "Help";

export type ShortcutGroup = "Chat" | "Navigation" | "View";

export type Chord = {
  key?: string;
  keys?: string[];
  code?: string;
  meta?: boolean;
  alt?: boolean;
  shift?: boolean;
  shiftOptional?: boolean;
};

export type Shortcut = {
  id: CommandId;
  label: string;
  group: ShortcutGroup;
  chord: Chord;
  digits?: boolean;
  whileTyping?: boolean;
  windowLevel?: boolean;
  displayKey?: string;
  menu?: MenuSubmenu;
  accelerator?: string;
};

export type ShortcutMatch = { shortcut: Shortcut; index?: number };

export type KeyStroke = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

export const SHORTCUTS: Shortcut[] = [
  { id: "new-chat", label: "New chat", group: "Chat", chord: { key: "n", meta: true }, menu: "File", accelerator: "CmdOrCtrl+N" },
  { id: "new-project", label: "New project", group: "Chat", chord: { key: "n", meta: true, shift: true }, menu: "File", accelerator: "Shift+CmdOrCtrl+N" },
  { id: "interrupt-turn", label: "Interrupt the running turn", group: "Chat", chord: { key: ".", meta: true }, whileTyping: true, displayKey: ".", menu: "File", accelerator: "CmdOrCtrl+." },
  { id: "open-launcher", label: "Apps", group: "Navigation", chord: { key: "k", meta: true }, whileTyping: true, menu: "Go", accelerator: "CmdOrCtrl+K" },
  { id: "open-recall", label: "Search this chat's history", group: "Navigation", chord: { key: "f", meta: true }, menu: "Go", accelerator: "CmdOrCtrl+F" },
  { id: "jump-to-chat", label: "Jump to chat 1-9", group: "Navigation", chord: { meta: true }, digits: true, displayKey: "1-9" },
  { id: "next-chat", label: "Next chat", group: "Navigation", chord: { key: "ArrowDown", code: "ArrowDown", meta: true, alt: true }, menu: "Go", accelerator: "Alt+CmdOrCtrl+Down" },
  { id: "previous-chat", label: "Previous chat", group: "Navigation", chord: { key: "ArrowUp", code: "ArrowUp", meta: true, alt: true }, menu: "Go", accelerator: "Alt+CmdOrCtrl+Up" },
  { id: "open-projects", label: "Projects", group: "Navigation", chord: { key: "p", meta: true, shift: true }, menu: "Go", accelerator: "Shift+CmdOrCtrl+P" },
  { id: "open-notes", label: "Notes", group: "Navigation", chord: { key: "o", meta: true, shift: true }, menu: "Go", accelerator: "Shift+CmdOrCtrl+O" },
  { id: "capture-note", label: "Capture a note", group: "Navigation", chord: { key: "n", code: "KeyN", meta: true, alt: true }, whileTyping: true, menu: "Go", accelerator: "Alt+CmdOrCtrl+N" },
  { id: "toggle-notes-list", label: "Toggle the notes list", group: "View", chord: { key: "\\", code: "Backslash", meta: true }, whileTyping: true, displayKey: "\\" },
  { id: "open-settings", label: "Settings", group: "Navigation", chord: { key: ",", meta: true }, displayKey: ",", menu: "Bridge", accelerator: "CmdOrCtrl+," },
  { id: "toggle-sidebar", label: "Toggle the sidebar", group: "View", chord: { key: "b", meta: true }, menu: "View", accelerator: "CmdOrCtrl+B" },
  { id: "toggle-fullscreen", label: "Fullscreen layout", group: "View", chord: { key: "f", code: "KeyF", meta: true, alt: true }, menu: "View", accelerator: "Alt+CmdOrCtrl+F" },
  { id: "toggle-dock", label: "Toggle the dock", group: "View", chord: { key: "0", code: "Digit0", meta: true, alt: true }, menu: "View", accelerator: "Alt+CmdOrCtrl+0" },
  { id: "open-dock-pane", label: "Open dock pane 1-9", group: "View", chord: { meta: true, alt: true }, digits: true, displayKey: "1-9" },
  { id: "expand-dock", label: "Expand the dock", group: "View", chord: { key: "Enter", code: "Enter", meta: true, alt: true }, displayKey: "↩", menu: "View", accelerator: "Alt+CmdOrCtrl+Enter" },
  { id: "zoom-in", label: "Zoom in", group: "View", chord: { key: "=", keys: ["=", "+"], meta: true, shiftOptional: true }, displayKey: "+", whileTyping: true, windowLevel: true, menu: "View", accelerator: "CmdOrCtrl+=" },
  { id: "zoom-out", label: "Zoom out", group: "View", chord: { key: "-", keys: ["-", "_"], meta: true, shiftOptional: true }, displayKey: "-", whileTyping: true, windowLevel: true, menu: "View", accelerator: "CmdOrCtrl+-" },
  { id: "zoom-reset", label: "Actual size", group: "View", chord: { key: "0", meta: true }, displayKey: "0", whileTyping: true, windowLevel: true, menu: "View", accelerator: "CmdOrCtrl+0" },
  { id: "show-shortcuts", label: "Keyboard shortcuts", group: "View", chord: { key: "/", meta: true }, displayKey: "/", menu: "Help", accelerator: "CmdOrCtrl+/" },
];

export const SHORTCUT_GROUPS: ShortcutGroup[] = ["Chat", "Navigation", "View"];

export const MENU_COMMAND_EVENT = "bridge-menu-command";

function metaHeld(stroke: KeyStroke): boolean {
  return stroke.metaKey || stroke.ctrlKey;
}

function modifiersMatch(stroke: KeyStroke, chord: Chord): boolean {
  if (chord.shiftOptional) return metaHeld(stroke) === !!chord.meta && stroke.altKey === !!chord.alt;
  return metaHeld(stroke) === !!chord.meta
    && stroke.altKey === !!chord.alt
    && stroke.shiftKey === !!chord.shift;
}

function keyMatches(stroke: KeyStroke, chord: Chord): boolean {
  if (chord.code && stroke.code === chord.code) return true;
  if (chord.keys) return chord.keys.some(key => stroke.key.toLowerCase() === key.toLowerCase());
  return !!chord.key && stroke.key.toLowerCase() === chord.key.toLowerCase();
}

export function strokeDigit(stroke: KeyStroke): number | undefined {
  const physical = /^Digit([0-9])$/.exec(stroke.code)?.[1];
  const printed = /^[0-9]$/.test(stroke.key) ? stroke.key : undefined;
  const digit = physical ?? printed;
  return digit === undefined ? undefined : Number(digit);
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function matchShortcut(stroke: KeyStroke, typing = false): ShortcutMatch | undefined {
  for (const shortcut of SHORTCUTS) {
    if (typing && !shortcut.whileTyping) continue;
    if (!modifiersMatch(stroke, shortcut.chord)) continue;
    if (shortcut.digits) {
      const digit = strokeDigit(stroke);
      if (digit === undefined || digit < 1) continue;
      return { shortcut, index: digit - 1 };
    }
    if (keyMatches(stroke, shortcut.chord)) return { shortcut };
  }
  return undefined;
}

const KEY_GLYPHS: Record<string, string> = {
  enter: "↩",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
  escape: "esc",
  " ": "space",
};

export function formatChord(shortcut: Shortcut): string {
  const { chord } = shortcut;
  const raw = chord.key ?? "";
  const glyph = shortcut.displayKey ?? KEY_GLYPHS[raw.toLowerCase()] ?? (raw.length === 1 ? raw.toUpperCase() : raw);
  return formatShortcut({ meta: chord.meta, alt: chord.alt, shift: chord.shift }, glyph);
}

export function isWindowLevel(id: CommandId): boolean {
  return shortcutFor(id).windowLevel === true;
}

export function shortcutsInGroup(group: ShortcutGroup): Shortcut[] {
  return SHORTCUTS.filter(shortcut => shortcut.group === group);
}

export function shortcutFor(id: CommandId): Shortcut {
  const found = SHORTCUTS.find(shortcut => shortcut.id === id);
  if (!found) throw new Error(`No shortcut declared for ${id}`);
  return found;
}

export function chordLabel(id: CommandId, digit?: number): string {
  const shortcut = shortcutFor(id);
  if (digit === undefined || !shortcut.digits) return formatChord(shortcut);
  return formatChord({ ...shortcut, displayKey: String(digit) });
}
