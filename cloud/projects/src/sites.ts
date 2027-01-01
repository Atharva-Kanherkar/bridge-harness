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

/** Language toolchains at the version a project pins. */
const TOOLCHAINS = ["nodejs.org", "static.rust-lang.org", "go.dev", "dl.google.com", "www.python.org", "mise-versions.jdx.dev", "mise.jdx.dev"];
/** Where package managers read from, beyond what the computer maker's own list of registries has. */
const REGISTRIES = ["index.crates.io", "repo.maven.apache.org", "services.gradle.org", "plugins.gradle.org", "plugins-artifacts.gradle.org", "rubygems.org", "index.rubygems.org", "repo.packagist.org", "api.nuget.org", "repo.hex.pm", "builds.hex.pm", "pub.dev"];
/** What test browsers are downloaded from, for any project that uses one. */
const BROWSER_DOWNLOADS = ["cdn.playwright.dev", "playwright.download.prss.microsoft.com"];

const allow = (domain: string): NetworkRule => ({ domain, action: "allow" });
const read = (domain: string, paths?: string[]): NetworkRule => ({ domain, action: "allow", methods: ["GET", "HEAD"], ...(paths && { paths }) });

/**
 * Package registries, the system's packages and reading GitHub, plus `approved`: what the person allowed, and what their agents talk to. On
 * github.com only reads pass, and a fetch of the project's own repository: `git push` is a POST and is refused.
 */
export function networkRules(repo: string | null, approved: readonly string[]): NetworkRule[] {
  return [
    { include: "package-registries" },
    { include: "os-packages" },
    ...TOOLCHAINS.map(allow),
    ...BROWSER_DOWNLOADS.map(allow),
    ...REGISTRIES.map(domain => read(domain)),
    // Go's proxy sends its larger modules from here.
    read("storage.googleapis.com", ["/chrome-for-testing-public/*", "/proxy-golang-org-prod/*"]),
    read("github.com"),
    // PHP's registry sends Composer to /repos/<owner>/<name>/zipball, and a rule takes a * only at the end of a path.
    read("api.github.com", ["/repos/*"]),
    ...(repo ? [{ domain: "github.com", action: "allow" as const, methods: ["POST"], paths: [`/${repo}/git-upload-pack`, `/${repo}.git/git-upload-pack`] }] : []),
    ...["codeload.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "raw.githubusercontent.com"].map(domain => read(domain)),
    ...approved.map(allow),
  ];
}
