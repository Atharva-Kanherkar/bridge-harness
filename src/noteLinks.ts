const NOTE_LINK = /^bridge:\/\/p\/([A-Za-z0-9_-]{1,64})$/i;

export function parseNoteLink(url: string): string | undefined {
  return NOTE_LINK.exec(url.trim())?.[1];
}

export const noteLink = (id: string) => `bridge://p/${id}`;
