export type ShortcutModifiers = { meta?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean };

export const MAC_GLYPHS = { ctrl: "⌃", alt: "⌥", shift: "⇧", meta: "⌘" } as const;

type NavigatorLike = { platform?: string; userAgentData?: { platform?: string } };

export function isMacPlatform(nav: NavigatorLike | undefined = typeof navigator === "undefined" ? undefined : navigator): boolean {
  const platform = `${nav?.userAgentData?.platform ?? ""} ${nav?.platform ?? ""}`.toLowerCase();
  return !/linux|win|x11|cros/.test(platform);
}

export function formatShortcut(modifiers: ShortcutModifiers, key: string, mac = isMacPlatform()): string {
  if (mac) {
    const glyphs = [
      modifiers.ctrl ? MAC_GLYPHS.ctrl : "",
      modifiers.alt ? MAC_GLYPHS.alt : "",
      modifiers.shift ? MAC_GLYPHS.shift : "",
      modifiers.meta ? MAC_GLYPHS.meta : "",
    ];
    return `${glyphs.join("")}${key}`;
  }
  const words = [
    modifiers.meta || modifiers.ctrl ? "Ctrl" : "",
    modifiers.alt ? "Alt" : "",
    modifiers.shift ? "Shift" : "",
  ].filter(Boolean);
  return [...words, key].join("+");
}

export function modKey(key: string, mac = isMacPlatform()): string {
  return formatShortcut({ meta: true }, key, mac);
}
