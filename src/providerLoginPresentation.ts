import { isExternalUrl } from "./externalLinks";

export function providerLoginTerminalId(provider: string, account?: string): string {
  return account ? `${provider}:account:${account}` : provider;
}

const ANSI_SEQUENCE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)?)/g;
const HTTP_URL = /https?:\/\/[^\s<>"'\u001b]+/gi;

export function plainProviderLoginOutput(output: string): string {
  return output
    .replace(ANSI_SEQUENCE, "")
    .replaceAll("\r", "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
}

export function providerLoginUrl(output: string): string | null {
  const candidates = plainProviderLoginOutput(output).match(HTTP_URL) ?? [];
  for (const candidate of candidates) {
    const url = candidate.replace(/[),.;]+$/, "");
    if (isExternalUrl(url)) return url;
  }
  return null;
}

const DEVICE_CODE = /\bcode\b[^A-Z0-9\n]{0,24}([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/i;

export function providerLoginCode(output: string): string | null {
  return plainProviderLoginOutput(output).match(DEVICE_CODE)?.[1] ?? null;
}
