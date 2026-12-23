/**
 * The size an image will be drawn at, read from the header in its data URI.
 *
 * An `<img>` has no height until the browser has decoded it, so the text under
 * an attached picture jumped down when it arrived. The header says the size
 * straight away, and only the few bytes that hold it are decoded.
 */

export interface ImageSize { width: number; height: number }

/** Bytes of a base64 body, decoded a piece at a time as they are asked for. */
class Bytes {
  private readonly start: number;
  readonly length: number;

  constructor(private readonly uri: string) {
    this.start = uri.indexOf(",") + 1;
    this.length = Math.floor((uri.length - this.start) / 4) * 3;
  }

  /** `count` bytes from `at`, or nothing when the image ends before them. */
  read(at: number, count: number): number[] | undefined {
    if (at < 0 || at + count > this.length) return undefined;
    const from = Math.floor(at / 3);
    const to = Math.ceil((at + count) / 3);
    const text = atob(this.uri.slice(this.start + from * 4, this.start + to * 4));
    const skip = at - from * 3;
    if (text.length < skip + count) return undefined;
    return Array.from({ length: count }, (_, index) => text.charCodeAt(skip + index));
  }
}

const big = (bytes: number[]) => bytes.reduce((value, byte) => value * 256 + byte, 0);
const little = (bytes: number[]) => big([...bytes].reverse());
const ascii = (bytes: number[] | undefined) => bytes ? String.fromCharCode(...bytes) : "";

function pngSize(bytes: Bytes): ImageSize | undefined {
  const box = bytes.read(16, 8);
  return box && { width: big(box.slice(0, 4)), height: big(box.slice(4)) };
}

function gifSize(bytes: Bytes): ImageSize | undefined {
  const box = bytes.read(6, 4);
  return box && { width: little(box.slice(0, 2)), height: little(box.slice(2)) };
}

function webpSize(bytes: Bytes): ImageSize | undefined {
  const kind = ascii(bytes.read(12, 4));
  if (kind === "VP8X") {
    const box = bytes.read(24, 6);
    return box && { width: little(box.slice(0, 3)) + 1, height: little(box.slice(3)) + 1 };
  }
  if (kind === "VP8L") {
    const box = bytes.read(21, 4);
    if (!box) return undefined;
    const bits = little(box);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (kind === "VP8 ") {
    const box = bytes.read(26, 4);
    return box && { width: little(box.slice(0, 2)) & 0x3fff, height: little(box.slice(2)) & 0x3fff };
  }
  return undefined;
}

/** Whether a JPEG's EXIF block turns the picture on its side. Browsers draw it turned. */
function turned(bytes: Bytes, at: number, length: number): boolean {
  if (ascii(bytes.read(at, 6)) !== "Exif\0\0") return false;
  const tiff = at + 6;
  const order = ascii(bytes.read(tiff, 2));
  if (order !== "II" && order !== "MM") return false;
  const number = order === "II" ? little : big;
  const offset = bytes.read(tiff + 4, 4);
  if (!offset) return false;
  const directory = tiff + number(offset);
  const count = bytes.read(directory, 2);
  if (!count) return false;
  for (let index = 0; index < number(count); index += 1) {
    const field = directory + 2 + index * 12;
    if (field + 12 > at + length) return false;
    const entry = bytes.read(field, 10);
    if (!entry) return false;
    if (number(entry.slice(0, 2)) === 0x0112) return number(entry.slice(8, 10)) >= 5;
  }
  return false;
}

function jpegSize(bytes: Bytes): ImageSize | undefined {
  let at = 2;
  let sideways = false;
  while (at < bytes.length) {
    const marker = bytes.read(at, 2);
    if (!marker || marker[0] !== 0xff) return undefined;
    const kind = marker[1]!;
    // A run of fill bytes before a marker.
    if (kind === 0xff) { at += 1; continue; }
    const size = bytes.read(at + 2, 2);
    if (!size) return undefined;
    const length = big(size);
    if (length < 2) return undefined;
    // The frame headers, less the three table markers that share their range.
    if (kind >= 0xc0 && kind <= 0xcf && kind !== 0xc4 && kind !== 0xc8 && kind !== 0xcc) {
      const box = bytes.read(at + 5, 4);
      if (!box) return undefined;
      const height = big(box.slice(0, 2));
      const width = big(box.slice(2));
      return sideways ? { width: height, height: width } : { width, height };
    }
    if (kind === 0xda || kind === 0xd9) return undefined;
    if (kind === 0xe1) sideways ||= turned(bytes, at + 4, length - 2);
    at += 2 + length;
  }
  return undefined;
}

function read(uri: string): ImageSize | undefined {
  if (!/^data:image\/[^,]*;base64,/i.test(uri.slice(0, 100))) return undefined;
  const bytes = new Bytes(uri);
  const head = bytes.read(0, 12);
  if (!head) return undefined;
  const text = ascii(head);
  if (text.startsWith("\x89PNG\r\n\x1a\n")) return pngSize(bytes);
  if (text.startsWith("GIF8")) return gifSize(bytes);
  if (text.startsWith("RIFF") && text.endsWith("WEBP")) return webpSize(bytes);
  if (head[0] === 0xff && head[1] === 0xd8) return jpegSize(bytes);
  return undefined;
}

/** The image's own size, or nothing when its header does not say or is damaged. */
export function imageSize(uri: string): ImageSize | undefined {
  try {
    const size = read(uri);
    return size && size.width > 0 && size.height > 0 ? size : undefined;
  } catch {
    // `atob` refuses text that is not base64.
    return undefined;
  }
}

/** The size drawn when a picture may be no taller than `maxHeight`, never enlarged. */
export function fitHeight(size: ImageSize, maxHeight: number): ImageSize {
  const scale = Math.min(1, maxHeight / size.height);
  return { width: Math.round(size.width * scale * 100) / 100, height: Math.round(size.height * scale * 100) / 100 };
}
