const SHELL_FENCES = new Set(["bash", "sh", "zsh", "shell", "console", "shell-session", "shellsession", "terminal"]);
const SESSION_FENCES = new Set(["console", "shell-session", "shellsession", "terminal"]);

const PROMPT = /^\s*[$%](?: |$)/;
const CONTINUATION_PROMPT = /^\s*> /;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function isShellFence(lang: string): boolean {
  return SHELL_FENCES.has(lang.trim().toLowerCase());
}

function sanitize(text: string): string {
  return text.replace(CONTROL, "");
}

function fromTranscript(lines: string[]): string[] {
  const kept: string[] = [];
  let continues = false;
  for (const line of lines) {
    if (PROMPT.test(line)) {
      const command = line.replace(PROMPT, "");
      if (command.trim()) kept.push(command);
      continues = command.trimEnd().endsWith("\\");
    } else if (continues) {
      const command = line.replace(CONTINUATION_PROMPT, "");
      kept.push(command);
      continues = command.trimEnd().endsWith("\\");
    }
  }
  return kept;
}

export function commandFromFence(lang: string, body: string): string | null {
  if (!isShellFence(lang)) return null;
  const lines = sanitize(body).split("\n").map(line => line.trimEnd());
  const firstLine = lines.find(line => line.trim()) ?? "";
  const transcript = SESSION_FENCES.has(lang.trim().toLowerCase()) ? lines.some(line => PROMPT.test(line)) : PROMPT.test(firstLine);
  const kept = transcript ? fromTranscript(lines) : lines;
  while (kept.length && !kept[0].trim()) kept.shift();
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  return kept.length ? kept.join("\n") : null;
}

export function terminalRunInput(command: string, bracketedPaste: boolean): string {
  const text = sanitize(command).replace(/\r?\n/g, "\r");
  if (bracketedPaste) return `\x1b[200~${text}\x1b[201~\r`;
  return `${text.replace(/\t/g, " ")}\r`;
}
