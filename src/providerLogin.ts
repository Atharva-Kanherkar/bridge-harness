import type { AgentEvent } from "./types";
import { authModeFromText } from "./errors";
import { readWireKind } from "./transcript/wire";
import type { UsageProvider } from "./usage";
import { attachmentUris, type ConversationItem } from "./conversation";
import type { ComposerAttachment } from "./pasteAttachments";
import { accountLabel, accountProvider, normalizeAccount, supportsAccounts, type AccountChoice } from "./providerAccounts";
import { harnessLabel } from "./utils";

export function needsProviderSignIn(harness: string, message: string): UsageProvider | null {
  if (!["codex", "claude", "cursor", "opencode"].includes(harness)) return null;
  if (authModeFromText(message) === "api-key") return null;
  const expired = /(?:token|credentials?|session).{0,20}expired|expired (?:token|credentials?)|not (?:logged|signed) in|authentication (?:failed|required)|please (?:log|sign) ?in|re-?authenticate|invalid (?:access|refresh) token|\b401\s+(?:unauthorized|authentication)|refresh token.{0,80}(?:already used|revoked)/i;
  return expired.test(message) ? harness as UsageProvider : null;
}

export function providerSignInForEvent(harness: string, event: Pick<AgentEvent, "kind" | "text">): UsageProvider | null {
  return readWireKind(event.kind) === "error" ? needsProviderSignIn(harness, event.text ?? "") : null;
}

export type SignInTarget = { provider: UsageProvider; account?: string };

export function signInTarget(provider: UsageProvider, chat?: { harness: string; account?: string | null }): SignInTarget | null {
  const account = chat ? normalizeAccount(chat.harness, chat.account) : null;
  if (!account) return { provider };
  return supportsAccounts(provider) && accountProvider(provider).signIn === "cli" ? { provider, account } : null;
}

export function signInLabel(target: SignInTarget, accounts: readonly AccountChoice[]): string {
  const account = accountLabel(accounts, target.provider, target.account);
  return account ? `${harnessLabel(target.provider)} · ${account}` : harnessLabel(target.provider);
}

export type SignInRetry = { sessionId: string; payload?: { text: string; attachments: ComposerAttachment[] } };

export function signInRetryPayload(retry: SignInRetry | null, sessionId: string | undefined, items: ConversationItem[]): SignInRetry["payload"] {
  if (!retry || retry.sessionId !== sessionId) return undefined;
  const payload = retry.payload ?? lastUserPrompt(items);
  return payload && (payload.text || payload.attachments.length) ? payload : undefined;
}

function lastUserPrompt(items: ConversationItem[]): SignInRetry["payload"] {
  const last = items.filter(item => item.type === "message" && item.role === "user").at(-1);
  return last ? userPromptPayload(last) : undefined;
}

export function userPromptPayload(message: ConversationItem): { text: string; attachments: ComposerAttachment[] } {
  const attachments = attachmentUris(message.data).map(dataUri => ({
    id: crypto.randomUUID(),
    mediaType: dataUri.slice("data:".length, dataUri.indexOf(";")),
    dataUri,
  }));
  return { text: message.text.trim(), attachments };
}
