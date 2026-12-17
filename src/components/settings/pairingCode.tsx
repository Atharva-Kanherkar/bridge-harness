// The pairing QR code and its countdown, shared by both ways an iPhone pairs
// with this Mac (through Bridge Cloud, and directly on the network).

/** The QR code as the core drew it, black on white whatever the theme: a camera reads that best. */
export function QrCode({ rows, label }: { rows: string[]; label: string }) {
  const margin = 4;
  const side = rows.length + margin * 2;
  const path = rows
    .flatMap((row, y) => [...row].map((module, x) => (module === "1" ? `M${x + margin} ${y + margin}h1v1h-1z` : "")))
    .join("");
  return <svg role="img" aria-label={label} viewBox={`0 0 ${side} ${side}`} shapeRendering="crispEdges" className="size-44 shrink-0 rounded-lg bg-white">
    <path d={path} className="fill-black" />
  </svg>;
}

export function countdown(expiresAt: string, now: number): string {
  const left = Math.max(0, Math.round((Date.parse(expiresAt) - now) / 1000));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}
