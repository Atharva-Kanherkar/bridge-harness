"use client";

import { useEffect, useRef } from "react";
import OmarchyField from "./omarchy/OmarchyField";

export default function HeroBackdrop() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = ref.current;
    if (!host || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let frame = 0;
    let pending: { x: number; y: number } | null = null;

    const flush = () => {
      frame = 0;
      if (!pending) return;
      const box = host.getBoundingClientRect();
      host.style.setProperty("--mx", `${pending.x - box.left}px`);
      host.style.setProperty("--my", `${pending.y - box.top}px`);
      host.style.setProperty("--glow", pending.y - box.top > box.height ? "0" : "1");
      pending = null;
    };

    const onMove = (event: PointerEvent) => {
      pending = { x: event.clientX, y: event.clientY };
      if (!frame) frame = requestAnimationFrame(flush);
    };
    const onLeave = () => host.style.setProperty("--glow", "0");

    window.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerleave", onLeave);
    return () => {
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerleave", onLeave);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <div
      ref={ref}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden [--glow:0] [--mx:50%] [--my:34%]"
    >
      <OmarchyField />
      <div className="absolute inset-0 bg-dots omarchy:hidden [mask-image:radial-gradient(85%_75%_at_50%_35%,black_45%,transparent_85%)]" />

      <div
        className="absolute size-[460px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground opacity-[calc(var(--glow)*0.07)] blur-3xl transition-opacity duration-700"
        style={{ left: "var(--mx)", top: "var(--my)" }}
      />

      <div className="dot-spot absolute inset-0 omarchy:hidden bg-foreground opacity-[var(--glow)] transition-opacity duration-700" />
      <div className="absolute inset-x-0 bottom-0 h-32 bg-linear-to-t from-background to-transparent" />
    </div>
  );
}
