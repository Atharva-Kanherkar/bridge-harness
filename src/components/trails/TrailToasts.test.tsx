import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TrailMemberAdded } from "@/trails";
import { TrailToasts, trailToastsFor } from "./TrailToasts";

const added = (ref: string, newTrail = false, trailId = "t"): TrailMemberAdded => ({ trailId, trailTitle: "Archive a chat", member: { kind: "session", ref }, label: `Chat “${ref}”`, newTrail });
const words = (items: TrailMemberAdded[]) => renderToStaticMarkup(<TrailToasts toasts={trailToastsFor(items)} onOpen={() => {}} onUndo={() => {}} onDismiss={() => {}} />);

describe("trail toasts", () => {
  it("a trail just made is one card, however many chats it took", () => {
    const toasts = trailToastsFor([added("a", true), added("b", true), added("c", true)]);
    expect(toasts.map(toast => [toast.key, toast.chats])).toEqual([["t|new", 3]]);
    expect(words([added("a", true), added("b", true)])).toContain("“Archive a chat” holds 2 chats now.");
  });

  it("chats joining a trail that was there each get a card, once", () => {
    expect(trailToastsFor([added("a"), added("b"), added("a")]).map(toast => toast.key)).toEqual(["t|session|a", "t|session|b"]);
    expect(words([added("a")])).toContain("Chat “a” is now on “Archive a chat”.");
  });
});
