import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceConnection } from "./deviceConnection";
import { fitDeviceFrame } from "./deviceFrame";
import { toScreenPoint, toWheelDrag, WheelFinger, wheelStep, type TouchPoint } from "./deviceGestures";
import { keyInput } from "./deviceKeys";

const RECT = { left: 100, top: 50, width: 200, height: 400 };

describe("pointer to finger", () => {
  it("maps the drawn screen to 0..1 and ignores presses off it", () => {
    expect(toScreenPoint({ clientX: 200, clientY: 250 }, RECT)).toEqual({ x: 0.5, y: 0.5 });
    expect(toScreenPoint({ clientX: 99, clientY: 250 }, RECT)).toBeNull();
    expect(toScreenPoint({ clientX: 100, clientY: 50 }, { ...RECT, width: 0 })).toBeNull();
  });
  it("keeps a held finger on the edge it left by", () => {
    expect(toScreenPoint({ clientX: 900, clientY: -5 }, RECT, true)).toEqual({ x: 1, y: 0 });
  });
});

describe("wheel to finger", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("moves against the scroll, and reads line deltas", () => {
    expect(toWheelDrag({ clientX: 200, clientY: 250, deltaX: 0, deltaY: 40 }, RECT)!.delta.y).toBeCloseTo(-0.12);
    expect(toWheelDrag({ clientX: 200, clientY: 250, deltaX: 0, deltaY: 1, deltaMode: 1 }, RECT)!.delta.y).toBeCloseTo(-0.048);
  });
  it("starts again from the far side instead of touching an edge", () => {
    expect(wheelStep({ x: 0.5, y: 0.1 }, { x: 0, y: -0.2 })).toEqual({ start: { x: 0.5, y: 0.88 }, end: { x: 0.5, y: expect.closeTo(0.68) } });
    expect(wheelStep({ x: 0.5, y: 0.5 }, { x: 0, y: 0 })).toBeNull();
  });
  it("is one finger down, moves that add up to the scroll, and one finger up", () => {
    const sent: TouchPoint[] = [];
    const finger = new WheelFinger(point => { sent.push(point); return true; });
    finger.queue({ start: { x: 0.5, y: 0.5 }, delta: { x: 0, y: -0.1 } });
    finger.queue({ start: { x: 0.5, y: 0.5 }, delta: { x: 0, y: -0.1 } });
    vi.advanceTimersByTime(2000);
    expect(sent.map(point => point.phase).filter(phase => phase !== "move")).toEqual(["begin", "end"]);
    expect(sent[0].y - sent.at(-1)!.y).toBeCloseTo(0.2);
  });
  it("sends nothing more when no device takes the finger", () => {
    const send = vi.fn(() => false);
    new WheelFinger(send).queue({ start: { x: 0.5, y: 0.5 }, delta: { x: 0, y: -0.1 } });
    vi.advanceTimersByTime(2000);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("the body around the screen", () => {
  it.each([[{ width: 420, height: 700 }, { width: 576, height: 1280 }], [{ width: 420, height: 700 }, { width: 1280, height: 576 }], [{ width: 900, height: 600 }, { width: 800, height: 1000 }]])("fits %o for %o without changing its shape", (pane, stream) => {
    const frame = fitDeviceFrame(pane, stream)!;
    expect(frame.screen.width / frame.screen.height).toBeCloseTo(stream.width / stream.height);
    expect(frame.screen.width + frame.bezel * 2).toBeLessThanOrEqual(pane.width);
    expect(frame.screen.height + frame.bezel * 2).toBeLessThanOrEqual(pane.height);
  });
  it("draws nothing in a pane with no room", () => {
    expect(fitDeviceFrame({ width: 0, height: 10 }, { width: 1, height: 1 })).toBeNull();
  });
});

describe("keys", () => {
  const key = (key: string, more = {}) => keyInput({ key, metaKey: false, ctrlKey: false, isComposing: false, keyCode: 0, ...more });
  it("presses named keys, types characters, and leaves the rest to the app", () => {
    expect(key("Enter")).toEqual({ type: "press", name: "enter" });
    expect(key("ñ")).toEqual({ type: "text", text: "ñ" });
    expect(key("𝒜")).toEqual({ type: "text", text: "𝒜" });
    expect([key("Shift"), key("Dead"), key("F5"), key("v", { metaKey: true }), key("a", { isComposing: true }), key("a", { keyCode: 229 })]).toEqual([null, null, null, null, null, null]);
  });
});

describe("the live connection", () => {
  class FakeSocket {
    static OPEN = 1;
    static last: FakeSocket;
    readyState = 1;
    binaryType = "";
    sent: string[] = [];
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(readonly url: string) { FakeSocket.last = this; }
    send(text: string) { this.sent.push(text); }
    close() { this.readyState = 3; this.onclose?.(); }
    frame(flags: number, ...body: number[]) { this.onmessage?.({ data: new Uint8Array([flags, ...body]).buffer }); }
  }
  class FakeDecoder {
    static last: FakeDecoder;
    state = "unconfigured";
    chunks: { type: string; data: Uint8Array }[] = [];
    constructor(readonly init: { output: (frame: unknown) => void; error: (error: Error) => void }) { FakeDecoder.last = this; }
    configure() { this.state = "configured"; }
    decode(chunk: { type: string; data: Uint8Array }) { this.chunks.push(chunk); }
    close() { this.state = "closed"; }
  }
  const canvas = () => ({ width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }) }) as unknown as HTMLCanvasElement;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("VideoDecoder", FakeDecoder);
    vi.stubGlobal("EncodedVideoChunk", class { constructor(init: object) { Object.assign(this, init); } });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("gives the decoder each stream header together with the next key frame", () => {
    const live = new DeviceConnection("ws://x", canvas(), { onSize: vi.fn(), onEnd: vi.fn() });
    const socket = FakeSocket.last;
    socket.frame(0, 9);
    socket.frame(1, 7, 8);
    socket.frame(2, 5);
    socket.frame(0, 1);
    // The screen turned: a new header, and a key frame for it.
    socket.frame(1, 70);
    socket.frame(2, 50);
    expect(FakeDecoder.last.chunks.map(chunk => [chunk.type, [...chunk.data]])).toEqual([["key", [7, 8, 5]], ["delta", [1]], ["key", [70, 50]]]);
    live.close();
  });
  it("reports a size once, when a frame of that size is drawn", () => {
    const onSize = vi.fn();
    const live = new DeviceConnection("ws://x", canvas(), { onSize, onEnd: vi.fn() });
    const close = vi.fn();
    for (const [displayWidth, displayHeight] of [[576, 1280], [576, 1280], [1280, 576]]) FakeDecoder.last.init.output({ displayWidth, displayHeight, close });
    expect(onSize.mock.calls).toEqual([[{ width: 576, height: 1280 }], [{ width: 1280, height: 576 }]]);
    expect(close).toHaveBeenCalledTimes(3);
    live.close();
  });
  it("says once that the device is gone, and nothing after the pane closes it", () => {
    const onEnd = vi.fn();
    const lost = new DeviceConnection("ws://x", canvas(), { onSize: vi.fn(), onEnd });
    FakeSocket.last.close();
    FakeDecoder.last.init.error(new Error("late"));
    vi.advanceTimersByTime(20_000);
    expect(onEnd.mock.calls).toEqual([["The device disconnected."]]);
    expect(lost.send({ type: "rotate" })).toBe(false);
    const closed = vi.fn();
    new DeviceConnection("ws://x", canvas(), { onSize: vi.fn(), onEnd: closed }).close();
    vi.advanceTimersByTime(20_000);
    expect(closed).not.toHaveBeenCalled();
  });
  it("gives up on a device that sends no picture", () => {
    const onEnd = vi.fn();
    new DeviceConnection("ws://x", canvas(), { onSize: vi.fn(), onEnd });
    vi.advanceTimersByTime(10_000);
    expect(onEnd).toHaveBeenCalledWith("The device sent no picture.");
  });
});
