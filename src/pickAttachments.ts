import { bridgeApi } from "./api";
import { type ComposerAttachment, prepareImage, settleAttachments } from "./pasteAttachments";
import { pickFiles } from "./pathPicker";

export interface PickedAttachments {
  /** Images, ready to send the way a pasted one is. */
  images: ComposerAttachment[];
  /** Paths of everything else, for the draft's `@path` mentions. */
  paths: string[];
  /** Why a picked file is in neither list, when one is not. */
  error?: unknown;
}

/**
 * Opens one dialog for any file and sorts what was picked by its bytes.
 * `onReading` runs once files are chosen, with the work that reads them.
 */
export async function pickAttachments(onReading?: (count: number, work: Promise<unknown>) => void): Promise<PickedAttachments> {
  const picked = await pickFiles("Attach files", "/Users/you/Documents/data.json");
  if (picked.length === 0) return { images: [], paths: [] };
  const reading = settleAttachments(picked.map(async path => {
    const { image } = await bridgeApi.readImageFile(path);
    if (!image) return path;
    const bytes = Uint8Array.from(atob(image.base64Data), char => char.charCodeAt(0));
    return { id: crypto.randomUUID(), ...(await prepareImage(new Blob([bytes], { type: image.mediaType }))) };
  }));
  onReading?.(picked.length, reading);
  const { done, ...rest } = await reading;
  return {
    images: done.filter(item => typeof item !== "string"),
    paths: done.filter(item => typeof item === "string"),
    ...rest,
  };
}
