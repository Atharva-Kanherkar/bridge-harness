import { describe, expect, it } from "vitest";
import type { ThemeFile } from "../protocol/generated/protocol";
import { packsOf } from "./packs";

const theme = (id: string, pack?: [id: string, label: string]): ThemeFile =>
  ({ version: 1, id, name: id.toUpperCase(), appearance: "dark", colors: { canvas: "#101418" }, ...(pack ? { collection: { id: pack[0], label: pack[1] } } : {}) });

describe("the saved themes on screen", () => {
  it("shows one extension once, where its first theme is, and every other theme alone", () => {
    const [a, b, c, d] = [theme("a", ["vsx:x.y", "Dusk"]), theme("b"), theme("c", ["vsx:x.y", "Dusk"]), theme("d", ["vsx:x.z", "Dawn"])];
    expect(packsOf([a, b, c, d])).toEqual([
      { key: "vsx:x.y", name: "Dusk", isPack: true, themes: [a, c] },
      { key: "b", name: "B", isPack: false, themes: [b] },
      { key: "vsx:x.z", name: "Dawn", isPack: true, themes: [d] },
    ]);
    expect(packsOf([])).toEqual([]);
  });

  it("keeps a theme apart from a collection with the same id", () => {
    const [alone, part] = [theme("same"), theme("part", ["same", "Same"])];
    expect(packsOf([alone, part]).map(({ key, isPack, themes }) => [key, isPack, themes])).toEqual([["same", false, [alone]], ["same", true, [part]]]);
  });
});
