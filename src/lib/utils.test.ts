import { describe, expect, it } from "vitest";
import { cn, RADIUS_ROLES } from "./utils";

describe("cn", () => {
  it("lets a later role radius replace an earlier one, like the step radii", () => {
    // A compact button's size class must win over the base class: inside the
    // classic scope the two resolve to different radii.
    expect(cn("rounded-control px-2", "rounded-chip")).toBe("px-2 rounded-chip");
    expect(cn("rounded-lg", "rounded-badge")).toBe("rounded-badge");
    for (const role of RADIUS_ROLES) expect(cn("rounded-md", `rounded-${role}`)).toBe(`rounded-${role}`);
  });

  it("keeps the type scale apart from text colours", () => {
    expect(cn("text-ui text-foreground")).toBe("text-ui text-foreground");
  });
});
