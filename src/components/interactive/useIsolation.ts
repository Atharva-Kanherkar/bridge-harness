import { useEffect, useState } from "react";
import { bridgeApi } from "../../api";

let asked: Promise<boolean> | null = null;
let known: boolean | null = null;

function isolation(): Promise<boolean> {
  asked ??= bridgeApi.isolateAppPreviews().then(value => value === true, () => false).then(value => (known = value));
  return asked;
}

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
