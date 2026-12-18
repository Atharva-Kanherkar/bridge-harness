// (https://github.com/pingdotgg/t3code, MIT; see THIRD_PARTY_NOTICES.md).

import type { Harness, HarnessConfig } from "./types";

export type ProviderAccount = {
  id: string;
  label: string;
  homePath?: string;
  shadowHomePath?: string;
};

export type AccountChoice = { harness: Harness; id: string; label: string };

export type AccountSignIn = "cli" | "folderKey" | "apiKey";

export type AccountProvider = {
  signIn: AccountSignIn;
  variable: string;
  ownLogin: string;
  sharedHome: boolean;
  loginNote: string | null;
  key: { label: string; help: string; required: boolean; opencodeProvider?: string } | null;
};

export const ACCOUNT_PROVIDERS = {
  claude: {
    signIn: "cli",
    variable: "CLAUDE_CONFIG_DIR",
    ownLogin: "~/.claude, or CLAUDE_CONFIG_DIR when set",
    sharedHome: false,
    loginNote: null,
    key: null,
  },
  codex: {
    signIn: "cli",
    variable: "CODEX_HOME",
    ownLogin: "~/.codex, or CODEX_HOME when set",
    sharedHome: true,
    loginNote: "The account needs its own auth.json. If Codex keeps logins in the system keychain, switch it to file storage first.",
    key: null,
  },
  opencode: {
    signIn: "folderKey",
    variable: "XDG_DATA_HOME",
    ownLogin: "~/.local/share/opencode, or XDG_DATA_HOME when set",
    sharedHome: false,
    loginNote: "Only OpenCode's own data is kept apart. Everything else in the folder links to your usual data home, so tools the agent runs still find their installs.",
    key: {
      label: "OpenCode Go API key",
      help: "From opencode.ai. OpenCode stores it in this account's folder; Bridge does not keep it.",
      required: false,
      opencodeProvider: "opencode-go",
    },
  },
  cursor: {
    signIn: "apiKey",
    variable: "CURSOR_API_KEY",
    ownLogin: "cursor-agent login, kept in the Keychain",
    sharedHome: false,
    loginNote: "Cursor keeps its own login in a single Keychain item, so each extra account signs in with an API key from the Cursor dashboard instead.",
    key: {
      label: "Cursor API key",
      help: "Kept in the macOS Keychain, never in Bridge's settings.",
      required: true,
    },
  },
  pi: {
    signIn: "folderKey",
    variable: "PI_CODING_AGENT_DIR",
    ownLogin: "~/.pi/agent, or PI_CODING_AGENT_DIR when set",
    sharedHome: false,
    loginNote: "Run pi with PI_CODING_AGENT_DIR set to this folder to configure providers and sign in.",
    key: null,
  },
  grok: {
    signIn: "apiKey",
    variable: "XAI_API_KEY",
    ownLogin: "grok login, or XAI_API_KEY / GROK_API_KEY when set",
    sharedHome: false,
    loginNote: "Each extra Grok account signs in with its own xAI API key.",
    key: {
      label: "xAI API key",
      help: "Kept in the macOS Keychain, never in Bridge's settings.",
      required: true,
    },
  },
} as const satisfies Record<string, AccountProvider>;

export function envVarAccountProvider(label: string, variable: string): AccountProvider {
  return {
    signIn: "apiKey",
    variable,
    ownLogin: `Inherited ${variable} from your environment`,
    sharedHome: false,
    loginNote: `Each extra ${label} account launches with its own ${variable}.`,
    key: {
      label: `${label} API key`,
      help: "Kept in the macOS Keychain, never in Bridge's settings.",
      required: true,
    },
  };
}

export type AccountHarness = keyof typeof ACCOUNT_PROVIDERS;

export const ACCOUNT_HARNESSES = Object.keys(ACCOUNT_PROVIDERS) as AccountHarness[];

export function supportsAccounts(harness: string): harness is AccountHarness {
  return Object.prototype.hasOwnProperty.call(ACCOUNT_PROVIDERS, harness);
}

export function accountProvider(harness: AccountHarness): AccountProvider {
  return ACCOUNT_PROVIDERS[harness];
}

export function accountsOf(config: Pick<HarnessConfig, "advanced"> | undefined): ProviderAccount[] {
  const advanced = config?.advanced;
  if (!advanced || typeof advanced !== "object" || Array.isArray(advanced)) return [];
  const raw = (advanced as { accounts?: unknown }).accounts;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(entry => {
    if (!entry || typeof entry !== "object") return [];
    const { id, label, homePath, shadowHomePath } = entry as Record<string, unknown>;
    if (typeof id !== "string" || typeof label !== "string") return [];
    return [{
      id,
      label,
      ...(typeof homePath === "string" && homePath ? { homePath } : {}),
      ...(typeof shadowHomePath === "string" && shadowHomePath ? { shadowHomePath } : {}),
    }];
  });
}

export function accountChoices(harnesses: readonly HarnessConfig[]): AccountChoice[] {
  return harnesses
    .filter(config => config.enabled && config.id !== "bridge" && (supportsAccounts(config.id) || config.isOverride))
    .flatMap(config => accountsOf(config).map(account => ({ harness: config.id as Harness, id: account.id, label: account.label })));
}

export function normalizeAccount(harness: string, account: string | null | undefined): string | null {
  const trimmed = account?.trim();
  return trimmed && trimmed !== harness ? trimmed : null;
}

export function accountLabel(accounts: readonly AccountChoice[], harness: string, account: string | null | undefined): string | null {
  const id = normalizeAccount(harness, account);
  if (!id) return null;
  return accounts.find(choice => choice.harness === harness && choice.id === id)?.label ?? id;
}

export function accountIdFromLabel(label: string, harness: string, taken: readonly string[]): string {
  const base = label.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "").slice(0, 48) || "account";
  const reserved = new Set([...taken, harness]);
  if (!reserved.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!reserved.has(candidate)) return candidate;
  }
}

export function suggestedFolder(harness: string, id: string): string {
  return `~/.${harness}_${id.replace(/-/g, "_")}`;
}

export function loginCommand(harness: AccountHarness, account: Pick<ProviderAccount, "homePath" | "shadowHomePath">): string | null {
  if (ACCOUNT_PROVIDERS[harness].signIn !== "cli") return null;
  if (harness === "claude") {
    const home = shellPath(account.homePath ?? "");
    return `mkdir -p ${home} && CLAUDE_CONFIG_DIR=${home} claude auth login`;
  }
  const home = shellPath(account.shadowHomePath || account.homePath || "~/.codex");
  return `mkdir -p ${home} && CODEX_HOME=${home} codex login`;
}

const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

export function shellPath(path: string): string {
  if (path === "~") return path;
  const home = path.startsWith("~/") ? "~/" : "";
  const rest = path.slice(home.length);
  if (!rest) return path;
  return home + (SHELL_SAFE.test(rest) ? rest : `'${rest.replace(/'/g, "'\\''")}'`);
}

export function folderError(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return "Choose a folder for this account.";
  if (!(trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("/"))) return "Use a folder that starts with / or ~/.";
  return null;
}
