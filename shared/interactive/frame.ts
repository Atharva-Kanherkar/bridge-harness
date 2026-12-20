export const FRAME_VERSION = 1;

export const FRAME_POLICY =
  "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src data: blob:; font-src 'self' data:; " +
  "connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";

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

export function relayPage(hosts: readonly string[]): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>${RELAY_STYLE}</style></head><body><script>${relayScript(hosts)}</script></body></html>`;
}

export function relayDocument(hosts: readonly string[]): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}"><meta name="color-scheme" content="light dark"><style>${RELAY_STYLE}</style></head><body><script>${relayScript(hosts)}</script></body></html>`;
}
