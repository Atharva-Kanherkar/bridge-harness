import { createLucideIcon } from "lucide-react";

/** The mark for incognito chats: lucide's own `hat-glasses`, which the pinned
 *  lucide-react predates. The phone app imports the same icon from
 *  lucide-react-native. */
export const HatGlasses = createLucideIcon("HatGlasses", [
  ["path", { d: "M14 18a2 2 0 0 0-4 0", key: "bridge" }],
  ["path", { d: "m19 11-2.11-6.657a2 2 0 0 0-2.752-1.148l-1.276.61A2 2 0 0 1 12 4H8.5a2 2 0 0 0-1.925 1.456L5 11", key: "crown" }],
  ["path", { d: "M2 11h20", key: "brim" }],
  ["circle", { cx: "17", cy: "18", r: "3", key: "right-lens" }],
  ["circle", { cx: "7", cy: "18", r: "3", key: "left-lens" }],
]);
