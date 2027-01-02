// The document an interactive block's own HTML runs in (A9), and the small
// client it gets as `window.bridge`. The host builds it and hands it to the
// relay (`shared/interactive/frame.ts`), which runs it in an inner frame with
// `sandbox="allow-scripts"`. The client speaks to the host only through the
// relay, with `{ bridge: 1, id, method, params }` requests that the host
// answers with `{ bridge: 1, id, result }` or `{ bridge: 1, id, error }`.

import { FRAME_POLICY } from "../../../shared/interactive/frame";
import { sketchHead } from "../../../shared/interactive/sketch";
import { themeVariables } from "../../html-render/themeVariables";
import { styleVariables } from "../../mcp-apps/styleVariables";

export type FrameTheme = { theme: "light" | "dark"; variables: Record<string, string> };

/** A block's theme: the variables `notes_html` tells agents to color with, and
 *  the MCP Apps names. */
export const blockVariables = (anchor?: Element | null): Record<string, string> => ({ ...themeVariables(anchor), ...styleVariables(anchor) });

/** `window.bridge` where no host answers, as in an exported file: nothing is
 *  saved, and nothing waits. The same answers as the `notes_html` picture. */
export const STILL_CLIENT = `(()=>{"use strict";
const storage=Object.freeze({get:async()=>({value:null,rev:0}),set:async()=>({rev:1}),delete:async()=>({deleted:false}),list:async()=>({items:[],cursor:null})});
Object.defineProperty(window,"bridge",{value:Object.freeze({storage,download:async()=>({saved:false}),copy:async()=>({copied:false}),resize:()=>undefined})});
})();`;

/** What the block's script can call. Values are strings; a block stores JSON as text.
 *  The height it reports is its content's, not the frame's: `scrollHeight` never
 *  drops below the frame, so a block could grow but never shrink.
 *  Its first uncaught error or library that did not load is reported once;
 *  the ones after it usually follow from it. */
export const CLIENT_SCRIPT = `(()=>{"use strict";
const pending=new Map();let next=1;
const call=(method,params)=>new Promise((resolve,reject)=>{const id=next++;pending.set(id,{resolve,reject});parent.postMessage({bridge:1,id,method,params},"*");});
const theme=t=>{if(!t||typeof t!=="object")return;const root=document.documentElement;if(t.variables&&typeof t.variables==="object")for(const [name,value] of Object.entries(t.variables))if(/^--[a-z0-9-]+$/i.test(name)&&typeof value==="string")root.style.setProperty(name,value);if(t.theme==="light"||t.theme==="dark")root.style.colorScheme=t.theme;};
addEventListener("message",event=>{if(event.source!==parent)return;const m=event.data;if(!m||m.bridge!==1)return;
if(m.type==="theme"){theme(m.theme);return;}
if(m.type==="ping"){parent.postMessage({bridge:1,id:0,method:"host.pong",params:{nonce:m.nonce}},"*");return;}
const waiting=pending.get(m.id);if(!waiting)return;pending.delete(m.id);
if(m.error){const error=new Error(typeof m.error.message==="string"?m.error.message:String(m.error.code));Object.assign(error,m.error);waiting.reject(error);}else waiting.resolve(m.result);}); // raw-error: the block's own Error, built inside the frame
const opts=o=>o&&typeof o==="object"?o:{};
const storage=Object.freeze({
get:(scope,key)=>call("storage.get",{scope,key}),
set:(scope,key,value,options)=>call("storage.set",{scope,key,value,ifRev:opts(options).ifRev}),
delete:(scope,key,options)=>call("storage.delete",{scope,key,ifRev:opts(options).ifRev}),
list:(scope,options)=>{const o=opts(options);return call("storage.list",{scope,prefix:o.prefix,cursor:o.cursor,limit:o.limit});}});
let told=false;const tell=text=>{if(told)return;told=true;parent.postMessage({bridge:1,id:0,method:"host.error",params:{message:text}},"*");};
const words=value=>{try{return String(value&&value.message||value).slice(0,500);}catch(error){return "unknown";}};
addEventListener("error",event=>{const from=event.target;
if(from&&from!==window&&from.tagName){if(/^(script|link)$/i.test(from.tagName))tell("Could not load "+words(from.src||from.href||"a file"));return;}
if(!/^ResizeObserver loop/.test(event.message))tell(words(event.message||event.error));},true);
addEventListener("unhandledrejection",event=>{if(!event.reason||event.reason.code!=="declined")tell("Unhandled rejection: "+words(event.reason));});
let sent=0;const size=()=>{const height=Math.ceil(document.documentElement.getBoundingClientRect().height);if(height!==sent){sent=height;parent.postMessage({bridge:1,id:0,method:"host.resize",params:{height}},"*");}};
Object.defineProperty(window,"bridge",{value:Object.freeze({storage,download:(filename,mime,dataBase64)=>call("host.requestDownload",{filename,mime,dataBase64}),copy:text=>call("host.copy",{text}),resize:size})});
addEventListener("load",size);new ResizeObserver(size).observe(document.documentElement);
})();`;

function initialStyle(theme: FrameTheme): string {
  const declarations = Object.entries(theme.variables)
    .filter(([name, value]) => /^--[a-z0-9-]+$/i.test(name) && value && !/[;{}<>\\]/.test(value))
    .map(([name, value]) => `${name}:${value}`);
  return `<style>:root{color-scheme:${theme.theme === "dark" ? "dark" : "light"};${declarations.join(";")}}body{margin:0;font-family:var(--font-sans,system-ui);color:var(--color-text-primary,CanvasText);background:transparent}</style>`;
}

/**
 * The block's HTML with the frame policy first (the inner frame also inherits
 * it from the relay), Bridge's theme, the client, and the pen for a block
 * that draws with `sketch`. The block's own markup
 * follows; its own CSS still wins.
 */
export function widgetDocument(html: string, theme: FrameTheme, policy: string = FRAME_POLICY, client: string = CLIENT_SCRIPT): string {
  const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="color-scheme" content="light dark">${initialStyle(theme)}<script>${client}</script>${sketchHead(html)}`;
  const doctype = html.match(/^\s*(<!doctype\s+html\s*>)/i)?.[0] ?? "<!doctype html>";
  return `${doctype}${head}${html.replace(/^\s*<!doctype\s+html\s*>/i, "")}`;
}
