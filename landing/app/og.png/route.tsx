import { ImageResponse } from "next/og";
import { cardImageSize, siteName } from "../content/seo";

// Rendered once at build time by the framework's own image API.
// ImageResponse only understands inline styles, so this file is the one place
// they are the right tool.
export const dynamic = "force-static";

export async function GET() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          padding: 96,
          background: "#16181c",
          color: "#f2f3f5",
        }}
      >
        <div style={{ fontSize: 40, letterSpacing: 6, textTransform: "uppercase", color: "#9ba1ab" }}>{siteName}</div>
        <div style={{ marginTop: 28, fontSize: 84, fontWeight: 600, lineHeight: 1.08 }}>Delegate the coding.</div>
        <div style={{ fontSize: 84, fontWeight: 600, lineHeight: 1.08, color: "#9ba1ab" }}>Keep the judgment.</div>
        <div style={{ marginTop: 40, fontSize: 30, color: "#9ba1ab" }}>Codex, Claude Code and OpenCode on one team, on your Mac.</div>
      </div>
    ),
    cardImageSize,
  );
}
