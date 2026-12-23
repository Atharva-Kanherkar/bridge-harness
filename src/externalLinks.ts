import { open } from "@tauri-apps/plugin-shell";
import { isAppArtifactLink } from "./artifactLinks";
import { parseNoteLink } from "./noteLinks";

// Anchors and window.open() targets a bare WKWebView/WebView2 has no browser
// chrome to open — without this they either no-op or spawn an empty app
// window. Routing through the shell plugin's `open` hands the URL to the OS
// default browser instead. Scheme-gated to match the shell:allow-open scope
// in capabilities/default.json.
const EXTERNAL_SCHEME = /^(https?|mailto):/i;

/** An anchor carrying this attribute always leaves the app, even when the
 * router could show it inside — it is how an "open on GitHub" affordance says
 * that leaving is the whole point of the click. */
const SYSTEM_BROWSER_ATTRIBUTE = "data-system-browser";

const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** The desktop hands a URL to the OS default browser. A browser tab already
 * is one, so it opens a new tab there; `noopener` keeps the page it opens
 * from reaching back into Bridge. */
async function openOutside(url: string): Promise<void> {
  if (inTauri()) {
    await open(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * How long the router may think before a browser tab reserves the new tab.
 * A page may only open one shortly after the click (about a second in Safari),
 * and a router that waits on the backend can answer after that, when the
 * browser would block it. Well inside that window, so a fast answer never
 * reserves anything.
 */
export const ROUTER_GRACE_MS = 250;

/** A blank tab opened while the click still counts, with its opener cut so the
 * page it later shows cannot reach back into Bridge. Null when blocked. */
function reserveTab(): Window | null {
  const tab = window.open("", "_blank");
  if (tab) tab.opener = null;
  return tab;
}

async function routeSafely(router: InternalLinkRouter, url: string, click?: LinkClick): Promise<boolean> {
  try {
    return await (click ? router(url, click) : router(url));
  } catch {
    // A router that fails is a router that did not take the link; the
    // browser still gets it, so a bad route never strands a click.
    return false;
  }
}

export function isExternalUrl(url: string): boolean {
  return EXTERNAL_SCHEME.test(url.trim());
}

/**
 * Decides whether a URL has a home inside Bridge. Returning true means the
 * router took it — it has navigated somewhere — and the browser is not
 * involved; false leaves it to the OS. It may answer asynchronously, because
 * deciding can mean asking the backend which repository a workspace is on.
 */
export type InternalLinkRouter = (url: string, click?: LinkClick) => boolean | Promise<boolean>;

/** The click behind a `bridge://` link: where it was, and whether Command
 *  (Control elsewhere) was down. */
export interface LinkClick {
  anchor: Element;
  command: boolean;
}

let internalRouter: InternalLinkRouter | undefined;

/** Installed by the surface that can navigate (App), cleared when it unmounts.
 * A module-level slot rather than a prop because the click interceptor is
 * document-wide and is installed before React mounts. */
export function setInternalLinkRouter(router: InternalLinkRouter | undefined): void {
  internalRouter = router;
}

/** Hands the URL to the OS default browser, router or no router. */
export async function openInSystemBrowser(url: string): Promise<void> {
  if (!isExternalUrl(url)) return;
  await openOutside(url);
}

/** Opens a URL the way Bridge prefers: inside the app when something can show
 * it, in the OS default browser otherwise. */
export async function openExternalUrl(url: string): Promise<void> {
  if (!isExternalUrl(url)) return;
  const router = internalRouter;
  // The desktop's shell plugin needs no click to open a URL, so it can wait.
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

/** Installs a document-wide click interceptor so every rendered `<a href>` opens
 * through the router, and in the system browser when nothing claims it.
 * Installing twice would open every link twice, so the second call is a no-op. */
export function installExternalLinkHandler(): void {
  if (handlerInstalled) return;
  handlerInstalled = true;
  document.addEventListener("click", event => {
    if (event.defaultPrevented || event.button !== 0) return;
    const anchor = (event.target as HTMLElement | null)?.closest?.("a[href]");
    if (!anchor) return;
    const href = anchor.getAttribute("href") ?? "";
    // A notes page or `bridge://a/` link only ever opens inside Bridge: with
    // no router to take it, the click does nothing rather than reach a browser.
    if (parseNoteLink(href) || isAppArtifactLink(href)) {
      event.preventDefault();
      const router = internalRouter;
      if (router) void routeSafely(router, href, { anchor, command: event.metaKey || event.ctrlKey });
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
