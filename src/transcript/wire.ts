declare const WIRE_KIND: unique symbol;

export type WireKind = { readonly [WIRE_KIND]: "bridge.wire" };

export function asWireKind(kind: string): WireKind {
  return kind as unknown as WireKind;
}

export function readWireKind(kind: WireKind): string {
  return kind as unknown as string;
}
