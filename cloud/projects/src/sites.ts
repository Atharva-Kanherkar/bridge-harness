/** Which sites a project's computers may open. */

export interface NetworkRule {
  domain?: string;
  include?: string;
  action?: "allow";
  methods?: string[];
  paths?: string[];
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A site as an agent or a person writes it: `api.example.com`, with
 * `*.example.com` for everything below it. Null for anything that is not a
 * public host name: an address, a local name, or a wildcard over a whole
 * ending such as `*.com`.
 */
export function parseSite(raw: string): string | null {
  const text = raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, "");
  const wildcard = text.startsWith("*.");
  const labels = (wildcard ? text.slice(2) : text).split(".");
  if (labels.length < 2 || text.length > 253 || !labels.every(label => LABEL.test(label))) return null;
  const last = labels.at(-1) ?? "";
  if (!/^([a-z]{2,63}|xn--[a-z0-9-]+)$/.test(last) || ["local", "localhost", "internal", "test", "invalid"].includes(last)) return null;
  return text;
}

/** Claude's own sign-in and API. */
const CLAUDE = ["api.anthropic.com", "platform.claude.com", "claude.ai", "claude.com", "console.anthropic.com"];
/** Language toolchains at the version a project pins. */
const TOOLCHAINS = ["nodejs.org", "static.rust-lang.org", "go.dev", "dl.google.com", "www.python.org", "mise-versions.jdx.dev", "mise.jdx.dev"];
/** What test browsers are downloaded from, for any project that uses one. */
const BROWSER_DOWNLOADS = ["cdn.playwright.dev", "playwright.download.prss.microsoft.com"];

const allow = (domain: string): NetworkRule => ({ domain, action: "allow" });

/**
 * Package registries, the system's packages, reading GitHub, and Claude, plus what the person approved. On github.com only reads pass, and a
 * fetch of the project's own repository: `git push` is a POST and is refused.
 */
export function networkRules(repo: string | null, approved: readonly string[]): NetworkRule[] {
  return [
    { include: "package-registries" },
    { include: "os-packages" },
    ...CLAUDE.map(allow),
    ...TOOLCHAINS.map(allow),
    ...BROWSER_DOWNLOADS.map(allow),
    { domain: "storage.googleapis.com", action: "allow", methods: ["GET", "HEAD"], paths: ["/chrome-for-testing-public/*"] },
    { domain: "github.com", action: "allow", methods: ["GET", "HEAD"] },
    ...(repo ? [{ domain: "github.com", action: "allow" as const, methods: ["POST"], paths: [`/${repo}/git-upload-pack`, `/${repo}.git/git-upload-pack`] }] : []),
    ...["codeload.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "raw.githubusercontent.com"].map(domain => ({
      domain,
      action: "allow" as const,
      methods: ["GET", "HEAD"],
    })),
    ...approved.map(allow),
  ];
}
