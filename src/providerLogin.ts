import type { AgentEvent } from "./types";
import { BUILT_IN_HARNESSES, registryAgentName } from "./acpRegistry";
import { agentAsksForSignIn, authModeFromText } from "./errors";
import { readWireKind } from "./transcript/wire";
import type { UsageProvider } from "./usage";
import { attachmentUris, type ConversationItem } from "./conversation";
import type { ComposerAttachment } from "./pasteAttachments";
import { accountLabel, accountProvider, normalizeAccount, supportsAccounts, type AccountChoice } from "./providerAccounts";
import { harnessLabel } from "./utils";

/** Only a failed provider operation can start recovery; a generic 403 could
 * be a policy refusal and must never open an unrelated login flow. */
export function needsProviderSignIn(harness: string, message: string): string | null {
  if (!["codex", "claude", "cursor", "opencode"].includes(harness)) {
    if (BUILT_IN_HARNESSES.has(harness)) return null;
    if (agentAsksForSignIn(message)) return harness;
    if (!registryAgentName(harness)) return null;
  }
  // A rejected API key is not an expired session. Opening the subscription
  // sign-in for it sends the user through a flow that cannot fix their key —
  // and, for someone who just replaced a subscription with a key on purpose,
  // undoes the thing they meant to do.
  if (authModeFromText(message) === "api-key") return null;
  const expired = /(?:token|credentials?|session).{0,20}expired|expired (?:token|credentials?)|not (?:logged|signed) in|authentication (?:failed|required)|requires authentication|please (?:log|sign) ?in|re-?authenticate|invalid (?:access|refresh) token|\b401\s+(?:unauthorized|authentication)|refresh token.{0,80}(?:already used|revoked)/i;
  return expired.test(message) ? harness : null;
}

/** Live provider errors only. Transcript text mentioning login is not a request. */
export function providerSignInForEvent(harness: string, event: Pick<AgentEvent, "kind" | "text">): string | null {
  return readWireKind(event.kind) === "error" ? needsProviderSignIn(harness, event.text ?? "") : null;
}

/** Whom a sign-in is for: the provider, and the account a chat runs on when it
 * is not the user's own login. A chat on an account must sign that account
 * in; signing the own login in instead leaves the account expired, so the
 * retry fails the same way and the dialog opens again. */
export type SignInTarget = { provider: string; account?: string };

/** The harness a usage row's sign-in belongs to. Antigravity's limits come
 * from its CLI, while the agent that signs in is the one from the registry. */
export function usageHarness(provider: UsageProvider): string {
  return provider === "antigravity" ? "antigravity-acp" : provider;
}

/** Null when the chat's account cannot be signed in by its CLI: an account on
 * an API key or a pasted key is fixed in Settings, and running the CLI's login
 * would only refresh the own login again. */
export function signInTarget(provider: string, chat?: { harness: string; account?: string | null }): SignInTarget | null {
  const account = chat ? normalizeAccount(chat.harness, chat.account) : null;
  if (!account) return { provider };
  return supportsAccounts(provider) && accountProvider(provider).signIn === "cli" ? { provider, account } : null;
}

/** The dialog's name for a target, as Settings names an account sign-in. */
export function signInLabel(target: SignInTarget, accounts: readonly AccountChoice[]): string {
  const account = accountLabel(accounts, target.provider, target.account);
  return account ? `${harnessLabel(target.provider)} · ${account}` : harnessLabel(target.provider);
}

export type SignInRetry = { sessionId: string; payload?: { text: string; attachments: ComposerAttachment[] } };

/** The prompt a sign-in retry resends: the failed send's exact payload when
 * there is one, otherwise the transcript's last user turn with its images.
 * Only offered in the chat that hit the wall, so it never lands elsewhere. */
export function signInRetryPayload(retry: SignInRetry | null, sessionId: string | undefined, items: ConversationItem[]): SignInRetry["payload"] {
  if (!retry || retry.sessionId !== sessionId) return undefined;
  const payload = retry.payload ?? lastUserPrompt(items);
  return payload && (payload.text || payload.attachments.length) ? payload : undefined;
}

function lastUserPrompt(items: ConversationItem[]): SignInRetry["payload"] {
  const last = items.filter(item => item.type === "message" && item.role === "user").at(-1);
  return last ? userPromptPayload(last) : undefined;
}

/** A user message as the composer payload that would send it again. */
export function userPromptPayload(message: ConversationItem): { text: string; attachments: ComposerAttachment[] } {
  const attachments = attachmentUris(message.data).map(dataUri => ({
    id: crypto.randomUUID(),
    mediaType: dataUri.slice("data:".length, dataUri.indexOf(";")),
    dataUri,
  }));
  return { text: message.text.trim(), attachments };
}
