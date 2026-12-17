// A live device on a canvas: H.264 in over a loopback WebSocket, input out.
//
// The decoder handling is ported from Orca's use-emulator-video-stream.ts
// (MIT, see THIRD_PARTY_NOTICES.md).

import type { DeviceInput } from "./deviceKeys";
import type { Size } from "./deviceFrame";

// Annex B needs no avcC. High profile, level 4.0.
const CODEC = "avc1.640028";
const FIRST_FRAME_MS = 10_000;
const CONFIG = 1;
const KEY = 2;

export const VIDEO_UNSUPPORTED = "This system cannot decode the device's video.";

export function canPlayDeviceVideo(): boolean {
  return "VideoDecoder" in globalThis && "EncodedVideoChunk" in globalThis;
}

type Callbacks = {
  /** A frame was drawn at a size not seen before. */
  onSize: (size: Size) => void;
  /** Called once, and not after `close`. */
  onEnd: (message: string) => void;
};

export class DeviceConnection {
  private readonly socket: WebSocket;
  private readonly decoder: VideoDecoder;
  private readonly timer: ReturnType<typeof setTimeout>;
  private config: Uint8Array | null = null;
  private timestamp = 0;
  private ended = false;

  constructor(url: string, private readonly canvas: HTMLCanvasElement, private readonly callbacks: Callbacks) {
    const context = canvas.getContext("2d");
    this.decoder = new VideoDecoder({
      output: frame => {
        if (!this.ended && context) {
          clearTimeout(this.timer);
          const { displayWidth: width, displayHeight: height } = frame;
          const resized = canvas.width !== width || canvas.height !== height;
          if (resized) Object.assign(canvas, { width, height });
          context.drawImage(frame, 0, 0);
          if (resized) this.callbacks.onSize({ width, height });
        }
        frame.close();
      },
      error: () => this.end(VIDEO_UNSUPPORTED),
    });
    this.timer = setTimeout(() => this.end("The device sent no picture."), FIRST_FRAME_MS);
    this.socket = new WebSocket(url);
    this.socket.binaryType = "arraybuffer";
    this.socket.onmessage = event => { if (event.data instanceof ArrayBuffer) this.packet(new Uint8Array(event.data)); };
    this.socket.onclose = () => this.end("The device disconnected.");
  }

  /** False when there is no connection to take it. */
  send(input: DeviceInput): boolean {
    if (this.ended || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(input));
    return true;
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    this.socket.onclose = null;
    this.socket.close();
    if (this.decoder.state !== "closed") this.decoder.close();
  }

  private end(message: string): void {
    if (this.ended) return;
    this.close();
    this.callbacks.onEnd(message);
  }

  private packet(bytes: Uint8Array): void {
    const flags = bytes[0] ?? 0;
    const body = bytes.subarray(1);
    if (this.ended) return;
    // decode() and configure() can throw at once, which the decoder's own
    // error callback never sees.
    try {
      if (flags & CONFIG) {
        if (this.decoder.state === "unconfigured") this.decoder.configure({ codec: CODEC, optimizeForLatency: true });
        this.config = body.slice();
        return;
      }
      if (this.decoder.state !== "configured") return;
      const key = (flags & KEY) !== 0;
      let data = body;
      // The decoder needs SPS and PPS in the same chunk as the key frame.
      if (key && this.config) {
        data = new Uint8Array(this.config.length + body.length);
        data.set(this.config);
        data.set(body, this.config.length);
        this.config = null;
      }
      this.decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: ++this.timestamp, data }));
    } catch {
      this.end(VIDEO_UNSUPPORTED);
    }
  }
}

/** The picture on the canvas now, as a PNG. */
export function screenPicture(canvas: HTMLCanvasElement): Promise<File> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(new File([blob], "device-screen.png", { type: "image/png" })) : reject(new Error("Couldn't take a picture of the screen.")), "image/png");
  });
}
