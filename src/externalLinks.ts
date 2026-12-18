import { open } from "@tauri-apps/plugin-shell";
import { isAppArtifactLink } from "./artifactLinks";
import { parseNoteLink } from "./noteLinks";

const EXTERNAL_SCHEME = /^(https?|mailto):/i;

const SYSTEM_BROWSER_ATTRIBUTE = "data-system-browser";

const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function openOutside(url: string): Promise<void> {
  if (inTauri()) {
    await open(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export const ROUTER_GRACE_MS = 250;

function reserveTab(): Window | null {
  const tab = window.open("", "_blank");
  if (tab) tab.opener = null;
  return tab;
}

async function routeSafely(router: InternalLinkRouter, url: string): Promise<boolean> {
  try {
    return await router(url);
  } catch {
    return false;
  }
}

export function isExternalUrl(url: string): boolean {
  return EXTERNAL_SCHEME.test(url.trim());
}

export type InternalLinkRouter = (url: string) => boolean | Promise<boolean>;

let internalRouter: InternalLinkRouter | undefined;

export function setInternalLinkRouter(router: InternalLinkRouter | undefined): void {
  internalRouter = router;
}

export async function openInSystemBrowser(url: string): Promise<void> {
  if (!isExternalUrl(url)) return;
  await openOutside(url);
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!isExternalUrl(url)) return;
  const router = internalRouter;
  if (!router || inTauri()) {
    if (router && await routeSafely(router, url)) return;
    await openOutside(url);
    return;
  }
  const reserved: { tab: Window | null } = { tab: null };
  const grace = setTimeout(() => { reserved.tab = reserveTab(); }, ROUTER_GRACE_MS);
  const routed = await routeSafely(router, url);
  clearTimeout(grace);
  if (routed) {
    reserved.tab?.close();
    return;
  }
  if (reserved.tab) {
    reserved.tab.location.replace(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

let handlerInstalled = false;

export function installExternalLinkHandler(): void {
  if (handlerInstalled) return;
  handlerInstalled = true;
  document.addEventListener("click", event => {
    if (event.defaultPrevented || event.button !== 0) return;
    const anchor = (event.target as HTMLElement | null)?.closest?.("a[href]");
    if (!anchor) return;
    const href = anchor.getAttribute("href") ?? "";
    if (parseNoteLink(href) || isAppArtifactLink(href)) {
      event.preventDefault();
      const router = internalRouter;
      if (router) void routeSafely(router, href);
      return;
    }
    if (!isExternalUrl(href)) return;
    event.preventDefault();
    if (anchor.hasAttribute(SYSTEM_BROWSER_ATTRIBUTE)) {
      void openInSystemBrowser(href);
      return;
    }
    void openExternalUrl(href);
  });
}
