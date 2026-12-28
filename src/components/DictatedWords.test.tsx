// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { VoiceDraftSegments } from "@/voiceDictation";
import { DictatedWords } from "./DictatedWords";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

function show(finalized: string, provisional: string) {
  const separator = finalized && provisional ? " " : "";
  const segments: VoiceDraftSegments = { before: "Hi", lead: " ", finalized, separator, provisional, trail: " ", after: "bye" };
  act(() => root.render(<DictatedWords segments={segments} spoken={finalized + separator + provisional} />));
}
const texts = (kind: string) => [...host.querySelectorAll(`[data-voice-${kind}]`)].map(node => node.textContent).join("");

it("settles a word in place, so its colour can ease", () => {
  show("", "open a pull");
  const word = host.querySelectorAll("[data-voice-provisional]")[1];
  show("open a", "pull request");
  expect(host.contains(word)).toBe(true);
  expect(word.hasAttribute("data-voice-finalized")).toBe(true);
  expect(texts("provisional")).toBe(" pull request");
  expect(host.textContent).toBe("Hi open a pull request bye");
});

it("keeps every word of a long take in a bounded number of elements", () => {
  const words = Array.from({ length: 300 }, (_, index) => `w${index}`).join(" ");
  show(words, "and more");
  expect(texts("finalized")).toBe(words);
  expect(texts("provisional")).toBe(" and more");
  expect(host.querySelectorAll("span").length).toBeLessThan(50);
});
