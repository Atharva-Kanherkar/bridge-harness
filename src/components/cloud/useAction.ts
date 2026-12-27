import { useState } from "react";
import { friendlyError } from "../../errors";

/** Runs one change at a time and hands on what things look like after it. */
export function useAction<T>(onChange: (next: T) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function act(action: () => Promise<T>): Promise<boolean> {
    setBusy(true);
    try {
      onChange(await action());
      setError(undefined);
      return true;
    } catch (cause) {
      setError(friendlyError(cause, "That did not work. Try again."));
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, act };
}
