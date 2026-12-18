import policy from "./view-csp.txt?raw";

export const VIEW_CSP = policy.trim();

export const THEME_PRELUDE = `<script>(()=>{const apply=c=>{if(!c||typeof c!=="object")return;const root=document.documentElement;const vars=c.styles&&c.styles.variables;if(vars&&typeof vars==="object")for(const [name,value] of Object.entries(vars))if(name.startsWith("--")&&typeof value==="string")root.style.setProperty(name,value);if(c.theme==="light"||c.theme==="dark")root.style.colorScheme=c.theme;};addEventListener("message",event=>{if(event.source!==parent)return;const message=event.data;if(!message||typeof message!=="object")return;if(message.result&&message.result.hostContext)apply(message.result.hostContext);if(message.method==="ui/notifications/host-context-changed")apply(message.params);});})();</script>`;

export type InitialTheme = { theme: "light" | "dark"; variables: Record<string, string> };

function initialStyle(initial: InitialTheme | undefined): string {
  if (!initial) return "";
  const declarations = Object.entries(initial.variables)
    .filter(([name, value]) => /^--[a-z0-9-]+$/i.test(name) && value && !/[;{}<>\\]/.test(value))
    .map(([name, value]) => `${name}:${value}`);
  return `<style>:root{color-scheme:${initial.theme === "dark" ? "dark" : "light"};${declarations.join(";")}}</style>`;
}

export function viewDocument(html: string, initial?: InitialTheme): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${VIEW_CSP}"><meta name="color-scheme" content="light dark">${initialStyle(initial)}${THEME_PRELUDE}`;
  const prefix = html.match(/^\s*(<!doctype\s+html\s*>)/i)?.[0] ?? "<!doctype html>";
  return `${prefix}${meta}${html.replace(/^\s*<!doctype\s+html\s*>/i, "")}`;
}

export function personalViewDocument(html: string, initial?: InitialTheme): string {
  const source = JSON.stringify(viewDocument(html, initial)).replace(/</g, "\\u003c");
  return viewDocument(`<style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style>
<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="App preview"></iframe>
<script>
const inner=document.querySelector('iframe');
addEventListener('message',event=>{
  if(event.source===inner.contentWindow) parent.postMessage(event.data,'*');
  else if(event.source===parent) inner.contentWindow.postMessage(event.data,'*');
});
inner.srcdoc=${source};
</script>`);
}
