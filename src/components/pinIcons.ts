import { createLucideIcon } from "lucide-react";

// Keep the silhouette identical when a pin fills in or switches to Unpin on hover.
const needle = "M8.5 15.5 2.5 21.5";
const cap = "L13 5.5a1.77 1.77 0 0 1 2.5-2.5L21 8.5a1.77 1.77 0 0 1-2.5 2.5";
const base = "a5.5 5.5 0 0 1-.8 5.2L3.3 10.3a5.5 5.5 0 0 1 5.2-.8";
const body = `M8.5 9.5${cap}L14.5 15.5${base}Z`;

export const Pin = createLucideIcon("Pin", [
  ["path", { d: needle, key: "needle" }],
  ["path", { d: body, key: "body" }],
]);

export const Pinned = createLucideIcon("Pinned", [
  ["path", { d: needle, key: "needle" }],
  ["path", { d: body, fill: "currentColor", key: "body" }],
]);

export const PinOff = createLucideIcon("PinOff", [
  ["path", { d: needle, key: "needle" }],
  // Leave a gap above the slash so it stays distinct at 12px.
  ["path", { d: `M11 7.3${cap}L16.7 13M14.5 15.5${base}`, key: "body" }],
  ["path", { d: "M2.5 2.5 21.5 21.5", key: "slash" }],
]);
