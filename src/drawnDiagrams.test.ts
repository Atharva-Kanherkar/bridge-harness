import { describe, expect, it } from "vitest";
import { DrawnDiagrams } from "./drawnDiagrams";

describe("DrawnDiagrams", () => {
  it("keeps one drawing per source and colors", () => {
    const drawn = new DrawnDiagrams();
    drawn.set("a", "light", "<svg>light</svg>");
    drawn.set("a", "dark", "<svg>dark</svg>");
    expect(drawn.get("a", "light")).toBe("<svg>light</svg>");
    expect(drawn.get("a", "dark")).toBe("<svg>dark</svg>");
    expect(drawn.get("b", "light")).toBeUndefined();
  });

  it("forgets the drawing shown longest ago past its count", () => {
    const drawn = new DrawnDiagrams(2);
    drawn.set("a", "light", "1");
    drawn.set("b", "light", "2");
    drawn.get("a", "light");
    drawn.set("c", "light", "3");
    expect(drawn.size).toBe(2);
    expect(drawn.get("b", "light")).toBeUndefined();
    expect(drawn.get("a", "light")).toBe("1");
  });

  it("holds no more than its size, and counts a redrawn diagram once", () => {
    const drawn = new DrawnDiagrams(10, 10);
    drawn.set("a", "light", "123456");
    drawn.set("a", "light", "1234");
    drawn.set("b", "light", "123456");
    expect(drawn.size).toBe(2);
    drawn.set("c", "light", "12345");
    expect(drawn.get("a", "light")).toBeUndefined();
    expect(drawn.get("c", "light")).toBe("12345");
    drawn.set("huge", "light", "12345678901");
    expect(drawn.get("huge", "light")).toBeUndefined();
  });
});
