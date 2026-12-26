// The pages a phone opens full screen: an agent's HTML, or a Mermaid diagram,
// put together as the Mac puts them together, in the phone's own colors.

import { assemblePage, mapThemeVariables, type PageParts } from '@bridge/shared'
import type { Palette } from '../../../theme'

/** `src/html-render/page-csp.txt` and `page-base-css.txt`; page.test.ts holds them to the Mac's. */
export const PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https:; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; media-src data: blob: https:; connect-src https:; worker-src blob:; frame-src 'none'; base-uri 'none'; form-action 'none'"
export const PAGE_BASE_CSS =
  'html{box-sizing:border-box;padding:8px;background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;scrollbar-width:none}html::-webkit-scrollbar{display:none}*,*::before,*::after{box-sizing:inherit}body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono)}:where(:focus-visible){outline:2px solid var(--ring);outline-offset:-2px}:where(img:not(a img,button img)){cursor:zoom-in}'

// The Mac's bootstrap fits an iframe to its page and re-themes it live; a full-screen view needs neither.
const PARTS: PageParts = { csp: PAGE_CSP, baseCss: PAGE_BASE_CSS, bootstrap: '', viewport: 'width=device-width, initial-scale=1' }

/** The Mac's Mermaid, from the same release its app bundles. */
export const MERMAID_URL = 'https://cdn.jsdelivr.net/npm/mermaid@11.17.2/dist/mermaid.min.js'

const TOKENS: Record<string, keyof Palette> = {
  '--background': 'background',
  '--foreground': 'foreground',
  '--muted': 'muted',
  '--muted-foreground': 'mutedForeground',
  '--card': 'card',
  '--card-foreground': 'foreground',
  '--popover': 'card',
  '--popover-foreground': 'foreground',
  '--secondary': 'muted',
  '--secondary-foreground': 'foreground',
  '--border': 'border',
  '--input': 'border',
  '--ring': 'ring',
  '--primary': 'primary',
  '--primary-foreground': 'primaryForeground',
  '--destructive': 'destructive',
  '--destructive-foreground': 'primaryForeground',
  '--warning': 'warning',
  '--warning-foreground': 'primaryForeground',
  '--success': 'success',
  '--success-foreground': 'primaryForeground',
  '--info': 'info',
  '--info-foreground': 'primaryForeground',
  '--code': 'muted',
  '--code-foreground': 'foreground'
}

function theme(colors: Palette, scheme: 'light' | 'dark') {
  return {
    appearance: scheme,
    variables: mapThemeVariables((name) => {
      const key = TOKENS[name]
      return key ? colors[key] : ''
    })
  }
}

export function htmlPage(html: string, colors: Palette, scheme: 'light' | 'dark'): string {
  return assemblePage(html, theme(colors, scheme), PARTS)
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }

/** Mermaid reads the diagram's text from the element, so the text goes in escaped, never as markup. */
export function mermaidPage(code: string, colors: Palette, scheme: 'light' | 'dark'): string {
  const escaped = code.replace(/[&<>"]/g, (character) => ESCAPES[character] ?? character)
  const body =
    `<style>pre.mermaid svg{width:100%;max-width:100%!important;height:auto}</style>` +
    `<pre class="mermaid" style="margin:0;background:none">${escaped}</pre>` +
    `<p id="failed" hidden style="color:var(--muted-foreground)">This diagram could not be drawn.</p>` +
    `<script src="${MERMAID_URL}"></script>` +
    `<script>(function(){var fail=function(){document.getElementById("failed").hidden=false};` +
    `if(!window.mermaid){fail();return}` +
    `window.mermaid.initialize({startOnLoad:false,securityLevel:"strict",theme:${JSON.stringify(scheme === 'dark' ? 'dark' : 'default')}});` +
    `window.mermaid.run().catch(fail)})()</script>`
  return assemblePage(body, theme(colors, scheme), PARTS)
}
