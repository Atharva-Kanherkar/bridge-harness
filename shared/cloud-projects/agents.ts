/** The agents a cloud chat can run on, and the ways to sign each one in. The settings page and the projects server both read this. */

export type AgentId = "claude" | "codex" | "opencode";

export interface SignInField {
  id: string;
  label: string;
  /** Shown while empty. */
  example?: string;
  secret?: boolean;
  optional?: boolean;
  /** Takes a whole file, such as a service account's JSON. */
  long?: boolean;
}

export interface SignInWay {
  label: string;
  /** What to know before choosing it, in a sentence. */
  about: string;
  /** Where the value is found. */
  link?: string;
  fields: SignInField[];
}

/** The way that uses what the person already pays for. Their agent signs in on their own computer, so it has no fields. */
export const PLAN = "plan";

const KEY: SignInField = { id: "key", label: "API key", secret: true };
const MODEL: SignInField = { id: "model", label: "Model", example: "The name your company gave it", optional: true };

export const CLOUD_AGENTS: Record<AgentId, { name: string; plan: string | null; key: Record<string, SignInWay>; company: Record<string, SignInWay> }> = {
  claude: {
    name: "Claude Code",
    plan: "Claude Pro, Max, Team or Enterprise",
    key: { key: { label: "Anthropic", about: "Billed by Anthropic, by use.", link: "https://platform.claude.com/settings/keys", fields: [KEY] } },
    company: {
      bedrock: {
        label: "Amazon Bedrock",
        about: "Claude in your company's AWS account.",
        link: "https://console.aws.amazon.com/bedrock/home#/api-keys",
        fields: [{ id: "region", label: "Region", example: "us-east-1" }, { ...KEY, label: "Bedrock API key" }, { ...MODEL, example: "us.anthropic.claude-opus-5-6-v1" }],
      },
      vertex: {
        label: "Google Vertex AI",
        about: "Claude in your company's Google Cloud project.",
        fields: [{ id: "project", label: "Project ID", example: "my-company-ai" }, { id: "region", label: "Region", example: "global" }, { id: "account", label: "Service account key (JSON)", secret: true, long: true }, MODEL],
      },
      foundry: {
        label: "Microsoft Foundry",
        about: "Claude in your company's Azure subscription.",
        fields: [{ id: "resource", label: "Resource name", example: "my-company-ai" }, KEY, MODEL],
      },
      gateway: { label: "Company gateway", about: "A gateway your company runs in front of Claude.", fields: [{ id: "url", label: "Address", example: "https://ai.company.com" }, { ...KEY, label: "Token" }, MODEL] },
    },
  },
  codex: {
    name: "Codex",
    plan: "ChatGPT Plus, Pro, Business or Enterprise",
    key: { key: { label: "OpenAI", about: "Billed by OpenAI, by use.", link: "https://platform.openai.com/api-keys", fields: [KEY] } },
    company: {
      azure: {
        label: "Azure OpenAI",
        about: "OpenAI models in your company's Azure subscription.",
        fields: [{ id: "resource", label: "Resource name", example: "my-company-ai" }, KEY, { ...MODEL, label: "Deployment", optional: false }],
      },
      gateway: { label: "Company gateway", about: "A gateway that speaks OpenAI's Responses API.", fields: [{ id: "url", label: "Address", example: "https://ai.company.com/v1" }, { ...KEY, label: "Token" }, { ...MODEL, optional: false }] },
    },
  },
  opencode: {
    name: "OpenCode",
    plan: null,
    key: {
      zen: { label: "OpenCode Zen or Go", about: "Billed by OpenCode, or part of your Go plan.", link: "https://opencode.ai/auth", fields: [KEY] },
      openrouter: { label: "OpenRouter", about: "Many models, billed by OpenRouter.", link: "https://openrouter.ai/settings/keys", fields: [KEY] },
      openai: { label: "OpenAI", about: "Billed by OpenAI, by use.", link: "https://platform.openai.com/api-keys", fields: [KEY] },
      google: { label: "Google Gemini", about: "Billed by Google, by use.", link: "https://aistudio.google.com/apikey", fields: [KEY] },
    },
    company: {},
  },
};

export const isAgent = (name: unknown): name is AgentId => typeof name === "string" && Object.hasOwn(CLOUD_AGENTS, name);

/** The fields of a way to sign in, or null when the agent has no such way. */
export function wayOf(agent: AgentId, way: string): SignInWay | null {
  const { key, company } = CLOUD_AGENTS[agent];
  return Object.hasOwn(key, way) ? (key[way] ?? null) : Object.hasOwn(company, way) ? (company[way] ?? null) : null;
}
