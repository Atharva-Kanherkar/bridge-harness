import { importPKCS8, SignJWT } from "jose";
import type { Env } from "./env";

export interface ApnsConfig {
  teamId: string;
  keyId: string;
  privateKey: string;
  topic: string;
}

export type ApnsEnvironment = "production" | "development";

const HOSTS: Record<ApnsEnvironment, string> = {
  production: "https://api.push.apple.com",
  development: "https://api.sandbox.push.apple.com",
};

const TOKEN_TTL_MS = 50 * 60 * 1000;
const SEND_TIMEOUT_MS = 10_000;
const TEAM_OR_KEY = /^[A-Z0-9]{10}$/;
const TOPIC = /^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/;

export function apnsConfig(env: Env): ApnsConfig | null {
  const teamId = env.APNS_TEAM_ID?.trim() ?? "";
  const keyId = env.APNS_KEY_ID?.trim() ?? "";
  const privateKey = env.APNS_PRIVATE_KEY?.trim() ?? "";
  const topic = env.APNS_TOPIC?.trim() ?? "";
  if (!TEAM_OR_KEY.test(teamId) || !TEAM_OR_KEY.test(keyId) || !TOPIC.test(topic)) return null;
  if (!privateKey.includes("BEGIN PRIVATE KEY")) return null;
  return { teamId, keyId, privateKey, topic };
}

let cached: { id: string; jwt: string; at: number } | null = null;

export function resetApnsTokenCache(): void {
  cached = null;
}

export async function providerToken(config: ApnsConfig, now: number): Promise<string> {
  const id = `${config.teamId}:${config.keyId}`;
  if (cached && cached.id === id && now - cached.at < TOKEN_TTL_MS) return cached.jwt;
  const key = await importPKCS8(config.privateKey, "ES256");
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: config.keyId })
    .setIssuer(config.teamId)
    .setIssuedAt(Math.floor(now / 1000))
    .sign(key);
  cached = { id, jwt, at: now };
  return jwt;
}

export type PushKind = "alert" | "liveactivity";

export interface Push {
  kind: PushKind;
  deviceToken: string;
  environment: ApnsEnvironment;
  priority: 5 | 10;
  payload: unknown;
  expiration?: number;
  collapseId?: string;
}

export type PushOutcome = "ok" | "dead" | "failed";

const DEAD_REASONS = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic", "ExpiredToken"]);

export async function send(config: ApnsConfig, push: Push, now: number): Promise<PushOutcome> {
  let jwt: string;
  try {
    jwt = await providerToken(config, now);
  } catch {
    return "failed";
  }
  const headers: Record<string, string> = {
    authorization: `bearer ${jwt}`,
    "apns-topic": push.kind === "liveactivity" ? `${config.topic}.push-type.liveactivity` : config.topic,
    "apns-push-type": push.kind,
    "apns-priority": String(push.priority),
    "content-type": "application/json",
  };
  if (push.expiration !== undefined) headers["apns-expiration"] = String(push.expiration);
  if (push.collapseId) headers["apns-collapse-id"] = push.collapseId;
  let response: Response;
  try {
    response = await fetch(`${HOSTS[push.environment]}/3/device/${push.deviceToken}`, {
      method: "POST",
      headers,
      body: JSON.stringify(push.payload),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch {
    return "failed";
  }
  if (response.ok) {
    await response.body?.cancel();
    return "ok";
  }
  if (response.status === 410) {
    await response.body?.cancel();
    return "dead";
  }
  let reason = "";
  try {
    const body = (await response.json()) as { reason?: unknown };
    if (typeof body.reason === "string") reason = body.reason;
  } catch {
  }
  return response.status === 400 && DEAD_REASONS.has(reason) ? "dead" : "failed";
}
