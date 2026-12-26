import { afterEach } from "vitest";
import { chatViewState } from "./chatViewState";

// What a reader opened in a chat is remembered at module scope on purpose (the
// transcript unmounts on every switch). Tests reuse chat ids, so each starts
// with nothing remembered.
afterEach(() => { chatViewState.clear(); });

// jsdom has no PointerEvent, and Base UI's controls construct one on click.
// A MouseEvent subclass carries everything those handlers read.
if (typeof window !== "undefined" && typeof window.PointerEvent === "undefined") {
  class PointerEventPolyfill extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "mouse";
    }
  }
  window.PointerEvent = PointerEventPolyfill as unknown as typeof PointerEvent;
  globalThis.PointerEvent = window.PointerEvent;
}
