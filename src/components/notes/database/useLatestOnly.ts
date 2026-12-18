import { useMemo, useRef } from "react";

export interface LatestOnly {
  take: () => number;
  accept: (ticket: number) => boolean;
}

export function useLatestOnly(): LatestOnly {
  const issued = useRef(0);
  const applied = useRef(0);
  return useMemo(() => ({
    take: () => ++issued.current,
    accept: ticket => {
      if (ticket <= applied.current) return false;
      applied.current = ticket;
      return true;
    },
  }), []);
}
