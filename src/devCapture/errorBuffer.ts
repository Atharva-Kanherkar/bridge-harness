const MAX_ENTRIES = 12;
const MAX_LINE_LENGTH = 260;

export interface ErrorBuffer {
  push: (message: string) => void;
  snapshot: () => string[];
  clear: () => void;
}

export function createErrorBuffer(limit = MAX_ENTRIES): ErrorBuffer {
  const entries: string[] = [];
  return {
    push(message: string) {
      const normalized = message.replace(/\s+/g, " ").trim();
      if (!normalized) return;
      const clipped = normalized.length > MAX_LINE_LENGTH
        ? `${normalized.slice(0, MAX_LINE_LENGTH - 1)}…`
        : normalized;
      entries.push(clipped);
      while (entries.length > limit) entries.shift();
    },
    snapshot() {
      return [...entries];
    },
    clear() {
      entries.length = 0;
    },
  };
}

const sharedBuffer = createErrorBuffer();
let installed = false;

function formatArg(arg: unknown): string {
  if (arg instanceof Error) return arg.message ? `${arg.name}: ${arg.message}` : arg.name;
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

/**
 * Installs a lightweight dev-only listener that keeps the last N console/window
 * errors in memory so captures automatically include recent error context.
 */
export function installDevErrorBuffer(): () => void {
  if (installed || typeof window === "undefined") return () => {};
  installed = true;
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    sharedBuffer.push(args.map(formatArg).join(" "));
    originalError.apply(console, args);
  };
  const onError = (event: ErrorEvent) => {
    const loc = event.filename ? ` (${event.filename}:${event.lineno})` : "";
    sharedBuffer.push(`Uncaught: ${event.message || "Error"}${loc}`);
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    sharedBuffer.push(`Unhandled rejection: ${formatArg(event.reason)}`);
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    if (!installed) return;
    installed = false;
    console.error = originalError;
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}

export function getRecentDevErrors(): string[] {
  return sharedBuffer.snapshot();
}
