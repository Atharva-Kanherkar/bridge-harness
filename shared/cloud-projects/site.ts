/** The names of websites in cloud projects, as people, agents and admins write them. */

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
