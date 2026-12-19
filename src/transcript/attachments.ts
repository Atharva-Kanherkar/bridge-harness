/**
 * Image attachments persisted on a user turn, as renderable data URIs.
 *
 * The backend stamps `data.attachments = [{mediaType, dataUri}]` onto the
 * user's message event so the conversation can re-render what was sent after
 * a reload. Malformed payloads return [] — a bad attachment must never be
 * able to break the transcript row it rides on.
 */
export function attachmentUris(data: Record<string, unknown>): string[] {
  // A live event carries them at the top; a stored forest entry keeps the
  // event's `data` object, so after a reload they sit one level down.
  const nested = data.data && typeof data.data === "object" ? (data.data as Record<string, unknown>).attachments : undefined;
  const attachments = data.attachments ?? nested;
  if (!Array.isArray(attachments)) return [];
  return attachments.flatMap((attachment) => {
    const dataUri = (attachment as { dataUri?: unknown } | null)?.dataUri;
    return typeof dataUri === "string" && dataUri.startsWith("data:image/") ? [dataUri] : [];
  });
}
