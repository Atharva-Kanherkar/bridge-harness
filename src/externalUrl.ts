/** Whether a URL belongs to the system browser or mail app: http, https or mailto. */
const EXTERNAL_SCHEME = /^(https?|mailto):/i;

export function isExternalUrl(url: string): boolean {
  return EXTERNAL_SCHEME.test(url.trim());
}
