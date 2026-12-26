/**
 * The frame an interactive block runs in (A9, `docs/artifacts.md` D10).
 *
 * The host page (the web viewer, or Bridge) puts a frame with
 * `sandbox="allow-scripts"` on the page. That frame holds this relay. The
 * relay waits for one init message from its parent, carrying the widget's
 * document and one `MessagePort`, then runs the widget in an inner
 * `sandbox="allow-scripts"` srcdoc frame and forwards messages between the
 * inner frame and the port. Nothing else reaches it.
 *
 * The web serves the relay from `bridge-sandbox-<env>` with its policy as a
 * response header (`index.ts`); Bridge writes it into a srcdoc frame with the
 * same policy as a meta tag. Both frames have opaque origins: no cookies, no
 * storage, no parent page. The inner frame inherits the relay's policy, whose
 * `connect-src 'none'` and `frame-src 'none'` keep the widget from sending
 * anything out or navigating away.
 *
 * Design borrowed from the MCP Apps sandbox proxy
 * (github.com/modelcontextprotocol/ext-apps, `examples/basic-host`,
 * Apache-2.0): a relay on its own origin, its policy as a header, an
 * allowlist of embedding origins, and a self-test that `window.top` is out of
 * reach. This version hands the host a `MessagePort` instead of relaying
 * window messages, so another frame on the page cannot speak for the widget.
 */

/** Bumped when the init message or the relay's behavior changes; the URL is `/frame/v<n>`. */
export const FRAME_VERSION = 1;

/** The relay's policy: no network, no frames but its own srcdoc child, nothing but inline script. */
export const FRAME_POLICY =
  "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src data: blob:; font-src 'self' data:; " +
  "connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";

/**
 * An HTML block's policy (A15): the relay's, plus scripts from the six
 * library hosts Claude artifacts allow and styles and fonts from Google
 * Fonts. Still no fetch, socket, remote image or frame, and a block cannot
 * navigate itself out because its relay allows no frames. App blocks, which
 * can reach the reader's connectors, keep `FRAME_POLICY`.
 */
export const HTML_POLICY =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net/npm/ https://cdn.tailwindcss.com https://code.jquery.com https://unpkg.com https://cdn.plot.ly; " +
  "style-src 'unsafe-inline' https://fonts.googleapis.com; font-src data: https://fonts.gstatic.com; img-src data: blob:; media-src data: blob:; worker-src blob:; " +
  "connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

/** The relay path an HTML block uses; an app block uses `/frame/v<n>` itself. */
export const HTML_FRAME_PATH = `/frame/v${FRAME_VERSION}/html`;

/**
 * The relay's whole behavior. `hosts` are the origins it takes its one init message from.
 * It also keeps its own and the widget frame's `color-scheme` on the host's theme (from
 * init, then each theme message it passes on): a browser paints an opaque backdrop
 * behind a frame whose scheme differs from its element's, and Chromium does not give
 * a framed page the host's scheme on its own.
 */
export function relayScript(hosts: readonly string[]): string {
  const allowed = JSON.stringify(hosts).replace(/</g, "\\u003c");
  return `(()=>{"use strict";
const HOSTS=${allowed};
if(window.top===window){document.body.textContent="This page runs only inside a Bridge page.";return;}
try{void window.top.document;return;}catch(error){}
let port=null,inner=null;
const scheme=value=>{const name=value==="dark"?"dark":"light";document.documentElement.style.colorScheme=name;if(inner)inner.style.colorScheme=name;};
addEventListener("message",event=>{
  if(inner&&event.source===inner.contentWindow){if(port)port.postMessage(event.data);return;}
  if(port||event.source!==parent||!HOSTS.includes(event.origin))return;
  const data=event.data;
  if(!data||data.type!=="bridge-frame-init"||data.v!==${FRAME_VERSION}||typeof data.html!=="string"||event.ports.length!==1)return;
  port=event.ports[0];
  inner=document.createElement("iframe");
  scheme(data.theme);
  inner.setAttribute("sandbox","allow-scripts");
  inner.setAttribute("referrerpolicy","no-referrer");
  inner.title=typeof data.title==="string"?data.title.slice(0,200):"Interactive block";
  port.onmessage=message=>{const m=message.data;if(m&&m.bridge===1&&m.type==="theme"&&m.theme)scheme(m.theme.theme);if(inner.contentWindow)inner.contentWindow.postMessage(m,"*");};
  inner.srcdoc=data.html;
  document.body.append(inner);
});
parent.postMessage({type:"bridge-frame-ready",v:${FRAME_VERSION}},"*");
})();`;
}

const RELAY_STYLE = "html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{display:block;width:100%;height:100%;border:0}";

/** The relay page the sandbox Worker serves; its policy comes as a header. */
export function relayPage(hosts: readonly string[]): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>${RELAY_STYLE}</style></head><body><script>${relayScript(hosts)}</script></body></html>`;
}

/** The same relay as a srcdoc document, for Bridge: the policy rides as a meta tag.
 *  The block's frame inherits it, so an HTML block's relay carries `HTML_POLICY`. */
export function relayDocument(hosts: readonly string[], policy: string = FRAME_POLICY): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="color-scheme" content="light dark"><style>${RELAY_STYLE}</style></head><body><script>${relayScript(hosts)}</script></body></html>`;
}
