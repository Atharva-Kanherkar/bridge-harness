const SIDE_CHAT_COMMAND = /^\/(btw|side)\b\s*([\s\S]*)$/i;

export const SIDE_CHAT_COMMANDS: readonly string[] = ["btw", "side"];

export function parseSideChatCommand(text: string): { command: "btw" | "side"; query: string } | null {
  const match = SIDE_CHAT_COMMAND.exec(text.trim());
  if (!match) return null;
  return { command: match[1].toLowerCase() as "btw" | "side", query: match[2].trim() };
}

export function quoteSelection(text: string): string {
  return text
    .split("\n")
    .map(line => line.trimEnd())
    .filter(line => line.length > 0)
    .map(line => `> ${line}`)
    .join("\n");
}
