"use client";

import { useSyncExternalStore } from "react";
import ActionButton from "./ActionButton";
import { downloadPath, macDownloadPath } from "../content/site";

type Platform = "macos" | "linux" | "other";

/*
 * Only the macOS DMG is published. Mac visitors get it straight from the latest release;
 * Linux and other visitors are sent to /download, which says what exists. Mac visitors also
 * get a second link to /download, where the requirements and checksums are listed.
 */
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
  // Android also reports Linux; only desktop Linux gets the AppImage.
  if ((hint.includes("linux") || agent.includes("linux")) && !agent.includes("android")) return "linux";
  return "other";
}

const noop = () => () => {};

export default function DownloadButtons() {
  // Server markup advertises macOS, the platform the signed build targets first; the client
  // reads its own platform once on hydration, so the two never disagree mid-render.
  const platform = useSyncExternalStore(noop, detectPlatform, () => "macos" as Platform);
  const primary = primaryFor[platform];

  return (
    <div className="flex flex-col items-center justify-center gap-4 sm:flex-row">
      <ActionButton href={primary.href} label={primary.label} variant="primary" external={platform === "macos"} />
      {platform === "macos" && <ActionButton href={downloadPath} label="All platforms" />}
    </div>
  );
}
