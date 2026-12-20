import { useState } from "react";

export function useResetOnChange(key: readonly unknown[], reset: () => void): void {
  const [seen, setSeen] = useState(key);
  if (!sameKey(seen, key)) {
    setSeen(key);
    reset();
  }
}

function sameKey(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
}
