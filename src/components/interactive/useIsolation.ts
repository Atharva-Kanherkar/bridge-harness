// Whether Bridge may run HTML blocks' scripts (A9): only once the webview has
// WebRTC off (`preview_isolation.rs`), which CSP cannot block. Asked once per
// window; until it answers, and whenever it says no, blocks stay static.

import { useEffect, useState } from "react";
import { bridgeApi } from "../../api";

let asked: Promise<boolean> | null = null;
let known: boolean | null = null;

function isolation(): Promise<boolean> {
  asked ??= bridgeApi.isolateAppPreviews().then(value => value === true, () => false).then(value => (known = value));
  return asked;
}

/** For tests: forget the answer. */
export function resetIsolation() {
  asked = null;
  known = null;
}

export function useIsolatedPreviews(): boolean {
  const [isolated, setIsolated] = useState(known === true);
  useEffect(() => {
    let current = true;
    void isolation().then(value => {
      if (current) setIsolated(value);
    });
    return () => {
      current = false;
    };
  }, []);
  return isolated;
}
