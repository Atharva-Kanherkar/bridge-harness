import { expect, it } from "vitest";
import { isImeKey } from "./imeKey";

it("knows a composing key, and WebKit's confirming Enter after the composition ended", () => {
  expect(isImeKey({ isComposing: true, keyCode: 13 })).toBe(true);
  expect(isImeKey({ isComposing: false, keyCode: 229 })).toBe(true);
  expect(isImeKey({ isComposing: false, keyCode: 13 })).toBe(false);
});
