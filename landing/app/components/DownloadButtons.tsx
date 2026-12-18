"use client";

import { useSyncExternalStore } from "react";
import ActionButton from "./ActionButton";
import { downloadPath, macDownloadPath } from "../content/site";

type Platform = "macos" | "linux" | "other";

const primaryFor: Record<Platform, { href: string; label: string }> = {
  macos: { href: macDownloadPath, label: "Download for macOS" },
  linux: { href: downloadPath, label: "Download Bridge" },
  other: { href: downloadPath, label: "Download Bridge" },
};

function detectPlatform(): Platform {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const hint = (nav.userAgentData?.platform ?? navigator.platform ?? "").toLowerCase();
  const agent = navigator.userAgent.toLowerCase();
  if (hint.includes("mac") || agent.includes("macintosh")) return "macos";
  if ((hint.includes("linux") || agent.includes("linux")) && !agent.includes("android")) return "linux";
  return "other";
}

const noop = () => () => {};

export default function DownloadButtons() {
  const platform = useSyncExternalStore(noop, detectPlatform, () => "macos" as Platform);
  const primary = primaryFor[platform];

  return (
    <div className="flex flex-col items-center justify-center gap-4 sm:flex-row">
      <ActionButton href={primary.href} label={primary.label} variant="primary" external={platform === "macos"} />
      {platform === "macos" && <ActionButton href={downloadPath} label="All platforms" />}
    </div>
  );
}
