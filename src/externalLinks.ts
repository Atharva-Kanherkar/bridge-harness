import { open } from "@tauri-apps/plugin-shell";
import { isAppArtifactLink } from "./artifactLinks";
import { parseNoteLink } from "./noteLinks";
import { isExternalUrl } from "./externalUrl";

// Anchors and window.open() targets a bare WKWebView/WebView2 has no browser
// chrome to open — without this they either no-op or spawn an empty app
// window. Routing through the shell plugin's `open` hands the URL to the OS
// default browser instead. Scheme-gated to match the shell:allow-open scope
// in capabilities/default.json.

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

export { isExternalUrl };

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
  await openThrough(url, internalRouter);
}

/** Opens a URL with one router for this click, and in the OS default browser
 * when that router declines it. */
export async function openThrough(url: string, router: InternalLinkRouter | undefined): Promise<void> {
  if (!isExternalUrl(url)) return;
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

/** A web link someone clicked in chat text or a terminal. */
export interface LinkChoice {
  url: string;
  /** What the menu sits beside: the link, or its place in a terminal, which draws no element for it. */
  beside: Element | DOMRect;
  /** The pointer, which picks the line of a link that wraps. */
  point?: { x: number; y: number };
  /** Command (Control elsewhere) was down: take the first destination, without asking. */
  direct: boolean;
}

export type LinkChooser = (choice: LinkChoice) => Promise<void>;

let linkChooser: LinkChooser | undefined;

/** Installed by the link menu while it is mounted. */
export function setLinkChooser(chooser: LinkChooser | undefined): void {
  linkChooser = chooser;
}

/** Asks where a link should open. A window with no link menu opens it directly. */
export async function chooseLink(choice: LinkChoice): Promise<void> {
  await (linkChooser ? linkChooser(choice) : openExternalUrl(choice.url));
}

/** Words an agent wrote. A link on a button or a card already says where it goes. */
const CHAT_TEXT = "[data-conversation-content] .md, [data-approval-dock] .md";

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
    if (/^https?:/i.test(href.trim()) && anchor.closest(CHAT_TEXT)) {
      void chooseLink({ url: href.trim(), beside: anchor, point: { x: event.clientX, y: event.clientY }, direct: event.metaKey || event.ctrlKey });
      return;
    }
    void openExternalUrl(href);
  });
}
