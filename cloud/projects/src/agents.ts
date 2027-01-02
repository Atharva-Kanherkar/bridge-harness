import { CLOUD_AGENTS, PLAN, wayOf, type AgentId } from "../../../shared/cloud-projects/agents";
import { parseSite } from "../../../shared/cloud-projects/site";

/** A sign-in the person gave, as it is kept. */
export interface SignIn {
  way: string;
  values: Record<string, string>;
}

/** What a computer needs to run an agent: variables, files kept in memory, and the websites the agent itself talks to. */
interface Kit {
  env?: Record<string, string>;
  files?: Record<string, string>;
  sites: string[];
}

/** What `claude setup-token` prints once, good for a year on any computer. */
const CLAUDE_TOKEN = /^sk-ant-oat[A-Za-z0-9_-]{20,}$/;
const MAX_VALUE = 20_000;

const host = (url: string) => new URL(url).hostname;
const toml = (text: string) => JSON.stringify(text);

/** Codex on a company's own endpoint. The key goes in a variable, so this file holds none. */
const codexCompany = (url: string, { key = "", model = "" }: Record<string, string>): Kit => ({
  env: { CODEX_COMPANY_KEY: key },
  files: {
    "codex-config.toml": `model = ${toml(model)}\nmodel_provider = "company"\n\n[model_providers.company]\nname = "Company"\nbase_url = ${toml(url.replace(/\/+$/, ""))}\nenv_key = "CODEX_COMPANY_KEY"\nwire_api = "responses"\n`,
  },
  sites: [host(url)],
});
const ownModel = ({ model }: Record<string, string>): Record<string, string> => (model ? { ANTHROPIC_MODEL: model } : {});
/** Google names its hosts after the region, but for the ones that span several. */
const vertexHost = (region: string) => (region === "global" ? "aiplatform.googleapis.com" : ["us", "eu"].includes(region) ? `aiplatform.${region}.rep.googleapis.com` : `${region}-aiplatform.googleapis.com`);

/** Where OpenCode reads which models there are. Without it, it offers the ones it was built with. */
const OPENCODE_LISTS = ["models.opencode.ai", "models.dev"];

const KITS: Record<AgentId, Record<string, (values: Record<string, string>) => Kit>> = {
  claude: {
    plan: ({ token = "" }) => ({ env: { CLAUDE_CODE_OAUTH_TOKEN: token }, sites: ["api.anthropic.com", "platform.claude.com", "claude.ai", "claude.com"] }),
    key: ({ key = "" }) => ({ env: { ANTHROPIC_API_KEY: key }, sites: ["api.anthropic.com"] }),
    bedrock: ({ region = "", key = "", ...more }) => ({
      env: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: region, AWS_BEARER_TOKEN_BEDROCK: key, ...ownModel(more) },
      sites: [`bedrock-runtime.${region}.amazonaws.com`, `bedrock.${region}.amazonaws.com`],
    }),
    vertex: ({ project = "", region = "", account = "", ...more }) => ({
      env: { CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_VERTEX_PROJECT_ID: project, CLOUD_ML_REGION: region, GOOGLE_APPLICATION_CREDENTIALS: "/run/bridge/vertex.json", ...ownModel(more) },
      files: { "vertex.json": account },
      sites: [vertexHost(region), "oauth2.googleapis.com"],
    }),
    foundry: ({ resource = "", key = "", ...more }) => ({
      env: { CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_RESOURCE: resource, ANTHROPIC_FOUNDRY_API_KEY: key, ...ownModel(more) },
      sites: [`${resource}.services.ai.azure.com`],
    }),
    gateway: ({ url = "", key = "", ...more }) => ({ env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: key, ...ownModel(more) }, sites: [host(url)] }),
  },
  codex: {
    plan: ({ auth = "" }) => ({ files: { "codex-auth.json": auth }, sites: ["chatgpt.com", "auth.openai.com", "api.openai.com"] }),
    key: ({ key = "" }) => ({ files: { "codex-auth.json": JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: key }) }, sites: ["api.openai.com"] }),
    azure: values => codexCompany(`https://${values.resource}.openai.azure.com/openai/v1`, values),
    gateway: values => codexCompany(values.url ?? "", values),
  },
  opencode: {
    zen: ({ key = "" }) => ({ env: { OPENCODE_API_KEY: key }, sites: ["opencode.ai", ...OPENCODE_LISTS] }),
    openrouter: ({ key = "" }) => ({ env: { OPENROUTER_API_KEY: key }, sites: ["openrouter.ai", ...OPENCODE_LISTS] }),
    openai: ({ key = "" }) => ({ env: { OPENAI_API_KEY: key }, sites: ["api.openai.com", ...OPENCODE_LISTS] }),
    google: ({ key = "" }) => ({ env: { GOOGLE_GENERATIVE_AI_API_KEY: key }, sites: ["generativelanguage.googleapis.com", ...OPENCODE_LISTS] }),
  },
};

const json = (text: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** Codex's own sign-in file, with what it needs to renew itself. */
export const isCodexSignIn = (auth: string): boolean => typeof (json(auth)?.tokens as Record<string, unknown> | undefined)?.refresh_token === "string";

const CHECKS: Record<string, (value: string) => boolean> = {
  region: value => /^[a-z0-9-]{2,40}$/.test(value),
  project: value => /^[a-z][a-z0-9-]{4,62}$/.test(value),
  resource: value => /^[A-Za-z0-9-]{2,64}$/.test(value),
  model: value => /^[A-Za-z0-9][\w.:/@-]{0,199}$/.test(value),
  url: value => URL.canParse(value) && new URL(value).protocol === "https:" && !new URL(value).username && parseSite(host(value)) !== null,
  account: value => typeof json(value)?.private_key === "string",
  // One line of what a header can carry.
  key: value => /^[\x21-\x7e]{8,}$/.test(value),
};

/** The sign-in a person hands in, or the field that is not right. */
export function parseSignIn(agent: AgentId, way: string, given: Record<string, unknown>): { signIn: SignIn } | { problem: string } {
  const text = (name: string) => (typeof given[name] === "string" ? given[name].trim() : "");
  if (way === PLAN) {
    if (agent === "claude" && CLAUDE_TOKEN.test(text("token"))) return { signIn: { way, values: { token: text("token") } } };
    if (agent === "codex" && text("auth").length <= MAX_VALUE && isCodexSignIn(text("auth"))) return { signIn: { way, values: { auth: text("auth") } } };
    return { problem: "way" };
  }
  const found = wayOf(agent, way);
  if (!found) return { problem: "way" };
  const values: Record<string, string> = {};
  for (const { id, optional } of found.fields) {
    const value = text(id);
    if (!value && optional) continue;
    if (!value || value.length > MAX_VALUE || CHECKS[id]?.(value) === false) return { problem: id };
    values[id] = value;
  }
  return { signIn: { way, values } };
}

/** Everything the person's agents need on a computer. */
export interface Agents {
  env: Record<string, string>;
  files: Record<string, string>;
  /** When Codex's sign-in was kept: it renews itself, so its file alone does not tell a new one. */
  codexAt: number;
}

export interface Signed {
  agents: Agents;
  sites: string[];
  /** The secrets among it, by the name the person sees in their place. */
  secrets: Map<string, string>;
  /** Agents that run on a model the company named, and since when each is signed in. */
  ownModel: Set<AgentId>;
  at: Partial<Record<AgentId, number>>;
}

/** The strings in a sign-in file that open something. */
function* secretsIn(agent: AgentId, { way, values }: SignIn): Generator<string> {
  if (way === PLAN && agent === "codex") {
    const { tokens } = json(values.auth ?? "") as { tokens: Record<string, unknown> };
    for (const name of ["refresh_token", "access_token", "id_token"]) if (typeof tokens[name] === "string") yield tokens[name];
  } else if (way === PLAN) yield values.token ?? "";
  for (const { id, secret } of wayOf(agent, way)?.fields ?? []) {
    if (secret && values[id]) yield id === "account" ? String(json(values[id])?.private_key) : values[id];
  }
}

export function together(kept: Partial<Record<AgentId, SignIn & { at: number }>>): Signed {
  const signed: Signed = { agents: { env: {}, files: {}, codexAt: kept.codex?.at ?? 0 }, sites: [], secrets: new Map(), ownModel: new Set(), at: {} };
  for (const [name, signIn] of Object.entries(kept)) {
    const agent = name as AgentId;
    const kit = KITS[agent][signIn.way]?.(signIn.values);
    if (!kit) continue;
    Object.assign(signed.agents.env, kit.env);
    Object.assign(signed.agents.files, kit.files);
    signed.sites.push(...kit.sites);
    signed.at[agent] = signIn.at;
    // A company's provider has names of its own for models, so the one picked in the app means nothing there.
    if (Object.hasOwn(CLOUD_AGENTS[agent].company, signIn.way) && (signIn.way !== "gateway" || signIn.values.model)) signed.ownModel.add(agent);
    let number = 0;
    for (const secret of secretsIn(agent, signIn)) signed.secrets.set(`${agent.toUpperCase()}_SIGN_IN_TOKEN${number++ ? `_${number}` : ""}`, secret);
  }
  return signed;
}
