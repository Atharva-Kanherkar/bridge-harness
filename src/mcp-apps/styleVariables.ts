/** Bridge's tokens under the MCP Apps standard variable names, read where the
 *  frame sits: a scope such as Mission Control's classic look re-declares
 *  them below <html>. Its own module so the web viewer's interactive blocks
 *  can use it without the MCP Apps SDK. */
export function styleVariables(anchor?: Element | null): Record<string, string> {
  if (typeof document === "undefined") return {};
  const css = getComputedStyle(anchor ?? document.documentElement);
  const read = (name: string) => css.getPropertyValue(name).trim();
  const entries: [string, string][] = [
    ["--color-background-primary", read("--card")],
    ["--color-background-secondary", read("--muted")],
    ["--color-text-primary", read("--foreground")],
    ["--color-text-secondary", read("--muted-foreground")],
    ["--color-border-primary", read("--border")],
    ["--color-ring-primary", read("--ring")],
    ["--font-sans", read("--font-sans")],
    ["--font-mono", read("--font-mono")],
  ];
  return Object.fromEntries(entries.filter(([, value]) => value));
}
