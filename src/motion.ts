import { useEffect, useState } from "react";
import { useReducedMotion, type Transition } from "framer-motion";

export const BRIDGE_EASE = [0.22, 1, 0.36, 1] as const;

export const MOTION_DURATION = {
  tick: 0.16,
  reveal: 0.22,
  overlay: 0.26,
} as const;

export const MOTION_STAGGER = 0.04;

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  return reduced;
}

export function useMotionTransition(duration: number = MOTION_DURATION.reveal, delay = 0): Transition {
  const reduced = useReducedMotion();
  return reduced ? { duration: 0 } : { duration, delay, ease: BRIDGE_EASE };
}

export function useMotionStagger(duration: number = MOTION_DURATION.reveal): Transition {
  const reduced = useReducedMotion();
  return reduced
    ? { duration: 0 }
    : { duration, ease: BRIDGE_EASE, staggerChildren: MOTION_STAGGER };
}

export function scrollBehavior(): ScrollBehavior {
  const reduce = typeof window !== "undefined" ? window.matchMedia?.("(prefers-reduced-motion: reduce)") : undefined;
  return reduce?.matches ? "auto" : "smooth";
}
