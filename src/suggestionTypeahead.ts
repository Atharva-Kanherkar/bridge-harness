import type { SuggestCompletionResult } from "./protocol/generated/protocol";

const DEBOUNCE_MS = 400;

export function createSuggestionQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return (request: () => Promise<SuggestCompletionResult>, current: () => boolean): Promise<SuggestCompletionResult | undefined> => {
    const next = tail.then(() => current() ? request() : undefined);
    tail = next.catch(() => undefined);
    return next;
  };
}

export function scheduleSuggestion(options: {
  text: string;
  enabled: boolean;
  request: (text: string) => Promise<SuggestCompletionResult>;
  onResult: (result: SuggestCompletionResult | undefined) => void;
  generation: { current: number };
  debounceMs?: number;
  queue?: ReturnType<typeof createSuggestionQueue>;
  onError?: (error: unknown | undefined) => void;
}): () => void {
  const { text, enabled, request, onResult, generation } = options;
  onResult(undefined);
  if (!enabled || !text.trim()) {
    return () => {};
  }
  const mine = ++generation.current;
  const timer = window.setTimeout(() => {
    const current = () => generation.current === mine;
    const pending = options.queue ? options.queue(() => request(text), current) : request(text);
    pending
      .then(result => {
        if (generation.current !== mine) return;
        options.onError?.(undefined);
        onResult(result?.suggestion ? result : undefined);
      })
      .catch(error => {
        if (generation.current === mine) {
          onResult(undefined);
          options.onError?.(error);
        }
      });
  }, options.debounceMs ?? DEBOUNCE_MS);
  return () => {
    window.clearTimeout(timer);
    if (generation.current === mine) generation.current += 1;
  };
}
