import { useMemo } from "react";
import { HALO_R, R_HEAVY, R_NORMAL, layoutDiagram, truncateLabel, type DiagramEmphasis, type DiagramSpec } from "../diagramLayout";

function markColor(emphasis: DiagramEmphasis | undefined): string {
  return emphasis === "active" ? "var(--ring)" : "currentColor";
}

/**
 * Renders a locked DiagramSpec as inline SVG. No theme-tracking hook needed —
 * every mark is `currentColor` or `var(--ring)`, so it repaints for free when
 * the `dark` class flips, unlike the Mermaid output it replaces.
 */
// Chat prose is 15px; the SVG's labels are drawn at 11px, so a 1:1 render
// reads noticeably smaller than the text around it. Scaling the display
// size (viewBox untouched, so all geometry scales together) lands the
// labels at ~15px — the diagram reads at the same size as the prose.
const DISPLAY_SCALE = 1.35;

export function DiagramFigure({ spec }: { spec: DiagramSpec }) {
  const layout = useMemo(() => layoutDiagram(spec), [spec]);
  const { positions, outDegree, labelSides } = layout;

  return (
    // Sized to its own content via width/height attributes, not CSS —
    // max-width only ever shrinks a diagram wider than its column back
    // down to fit, it never stretches a small one to fill it.
    // oxlint-disable-next-line shadcn/no-arbitrary-values -- a diagram sits in prose of any size, so its spacing is in em
    <figure className="my-[0.9em] flex flex-col items-start gap-[0.6em] [&_svg]:h-auto [&_svg]:max-w-full">
      <svg
        viewBox={layout.viewBox}
        width={layout.width * DISPLAY_SCALE}
        height={layout.height * DISPLAY_SCALE}
        role="img"
        aria-label={spec.ariaLabel}
      >
        <g fill="none" strokeWidth={1.75}>
          {spec.edges.map((edge, index) => {
            const from = positions[edge.from];
            const to = positions[edge.to];
            const mid = (from.y + to.y) / 2;
            const d = edge.curve
              ? `M${from.x},${from.y} C${from.x},${mid} ${to.x},${mid} ${to.x},${to.y}`
              : `M${from.x},${from.y} L${to.x},${to.y}`;
            return (
              <path key={index} d={d} stroke={markColor(edge.emphasis)} opacity={edge.emphasis === "muted" ? 0.45 : 1} />
            );
          })}
        </g>

        {spec.nodes.map(node => {
          const pos = positions[node.id];
          const color = markColor(node.emphasis);
          const muted = node.emphasis === "muted";
          const radius = (outDegree[node.id] ?? 0) > 1 ? R_HEAVY : R_NORMAL;
          return (
            <g key={node.id} opacity={muted ? 0.45 : 1}>
              <circle cx={pos.x} cy={pos.y} r={radius} fill={color} />
              {node.marker === "checkpoint" && (
                <circle cx={pos.x} cy={pos.y} r={HALO_R} fill="none" stroke="var(--ring)" strokeWidth={1.5} opacity={0.55} />
              )}
              {node.marker === "tip" && (
                <circle
                  cx={pos.x} cy={pos.y} r={HALO_R} fill="none" stroke="var(--ring)" strokeWidth={1.5}
                  strokeDasharray="2.5 3" opacity={0.6}
                />
              )}
              {node.marker === "continues" && (
                <g fill={color}>
                  <circle cx={pos.x} cy={pos.y + 24} r={2} opacity={0.45} />
                  <circle cx={pos.x} cy={pos.y + 38} r={2} opacity={0.3} />
                  <circle cx={pos.x} cy={pos.y + 52} r={2} opacity={0.18} />
                </g>
              )}
            </g>
          );
        })}

        <g style={{ fontFamily: "var(--font-mono)", fontSize: 11 }}>
          {spec.nodes.filter(node => node.label).map(node => {
            const pos = positions[node.id];
            const color = markColor(node.emphasis);
            const muted = node.emphasis === "muted";
            const label = truncateLabel(node.label!);
            if (labelSides[node.id] === "below") {
              return (
                <text key={node.id} x={pos.x} y={pos.y + 22} textAnchor="middle" fill={color} opacity={muted ? 0.6 : 1}>
                  {label}
                </text>
              );
            }
            return (
              <g key={node.id}>
                <line x1={pos.x + 8} y1={pos.y} x2={pos.x + 20} y2={pos.y} stroke={color} strokeWidth={1.5} opacity={0.5} />
                <text x={pos.x + 26} y={pos.y + 3.5} fill={color} opacity={muted ? 0.6 : 1}>
                  {label}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
      {/* oxlint-disable-next-line shadcn/no-arbitrary-values -- the caption scales with the prose around the diagram */}
      <figcaption className="text-[0.82em] leading-relaxed text-muted-foreground">{spec.caption}</figcaption>
    </figure>
  );
}
