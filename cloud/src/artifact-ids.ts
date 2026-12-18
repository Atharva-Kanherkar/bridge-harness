const BASE62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const BASE62_LIMIT = 248;
const ID_LENGTH = 24;

export const ARTIFACT_ID = /^art_[A-Za-z0-9]{24}$/;
export const PUBLIC_TOKEN = /^pub_[A-Za-z0-9_-]{43}$/;
export const INVITE_ID = /^ainv_[A-Za-z0-9]{24}$/;
export const ACCESS_REQUEST_ID = /^areq_[A-Za-z0-9]{24}$/;
export const REPORT_ID = /^arep_[A-Za-z0-9]{24}$/;
export const COMMENT_ID = /^cmt_[A-Za-z0-9]{24}$/;
export const THREAD_ID = /^thr_[A-Za-z0-9]{24}$/;
export const DISPATCH_ID = /^dsp_[A-Za-z0-9]{24}$/;
export const PAGE_TOKEN_ID = /^ptok_[A-Za-z0-9]{24}$/;
export const CONTENT_HASH = /^[0-9a-f]{64}$/;
export const UPDATE_ID = /^[0-9a-f]{32}$/;
export const PAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type IdPrefix = "art" | "ainv" | "areq" | "arep" | "cmt" | "thr" | "dsp" | "ptok";

export function base62(length: number): string {
  let out = "";
  while (out.length < length) {
    const bytes = crypto.getRandomValues(new Uint8Array(length * 2));
    for (const byte of bytes) {
      if (byte >= BASE62_LIMIT) continue;
      out += BASE62[byte % 62];
      if (out.length === length) break;
    }
  }
  return out;
}

export function newArtifactScopedId(prefix: IdPrefix): string {
  return `${prefix}_${base62(ID_LENGTH)}`;
}

export function newArtifactId(): string {
  return newArtifactScopedId("art");
}

export function newPublicToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `pub_${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}
