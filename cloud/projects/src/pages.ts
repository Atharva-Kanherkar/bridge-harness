/** The few pages a browser shows while somebody connects GitHub. */

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (text: string) => text.replace(/[&<>"']/g, char => ENTITIES[char] ?? char);

const STYLE = `:root{color-scheme:light dark}body{font:15px/1.5 -apple-system,system-ui,sans-serif;max-width:26rem;margin:20vh auto;padding:0 1.25rem}
h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:.5rem 0}code{font:600 1.5rem ui-monospace,monospace;letter-spacing:.1em}
button{font:inherit;margin-top:1rem;padding:.5rem 1rem;border-radius:.5rem;border:0;background:CanvasText;color:Canvas;cursor:pointer}`;

export function page(status: number, title: string, body: string): Response {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title><style>${STYLE}</style><h1>${escape(title)}</h1>${body}</html>`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

const text = (line: string) => `<p>${escape(line)}</p>`;
const form = (action: string, fields: Record<string, string>, button: string) =>
  `<form method="post" action="${escape(action)}">${Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escape(value)}">`)
    .join("")}<button>${escape(button)}</button></form>`;

export const expiredPage = () => page(400, "This link has expired", text("Go back to Bridge and press Connect GitHub again."));
export const donePage = (login: string) => page(200, "GitHub is connected", text(`Connected as ${login}. You can close this page and go back to Bridge.`));
export const failedPage = () => page(502, "GitHub did not answer as expected", text("Go back to Bridge and try again in a minute."));

export const confirmPage = (login: string, code: string, state: string) =>
  page(200, `Connect ${login} to Bridge?`, `${text("Bridge on your computer shows this code. If it does not, close this page.")}<p><code>${escape(code)}</code></p>${form("/github/confirm", { state }, "The code matches, connect")}`);

export function createAppPage(origin: string, state: string): Response {
  const manifest = {
    name: `Bridge Cloud Bot ${state.slice(-4).replace(/[^A-Za-z0-9]/g, "0")}`,
    url: "https://github.com/bridge-harness",
    description: "Opens pull requests for work an agent did in Bridge Cloud.",
    hook_attributes: { url: `${origin}/github/hook`, active: false },
    redirect_url: `${origin}/github/created`,
    callback_urls: [`${origin}/github/callback`],
    request_oauth_on_install: true,
    public: false,
    default_permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    default_events: [],
  };
  return page(
    200,
    "Create the bot",
    `${text("Once per Bridge deployment. The bot opens pull requests and can only reach repositories you choose on the next page. You can change its name there.")}${form(`https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`, { manifest: JSON.stringify(manifest) }, "Create it on GitHub")}`,
  );
}
