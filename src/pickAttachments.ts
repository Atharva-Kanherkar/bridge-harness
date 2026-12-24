import { bridgeApi } from "./api";
import { type ComposerAttachment, prepareImage } from "./pasteAttachments";
import { pickFiles } from "./pathPicker";

export interface PickedAttachments {
  /** Images, ready to send the way a pasted one is. */
  images: ComposerAttachment[];
  /** Paths of everything else, for the draft's `@path` mentions. */
  paths: string[];
}

/** Opens one dialog for any file and sorts what was picked by its bytes. */
export async function pickAttachments(): Promise<PickedAttachments> {
  const picked = await pickFiles("Attach files", "/Users/you/Documents/data.json");
  const read = await Promise.all(picked.map(async path => {
    const { image } = await bridgeApi.readImageFile(path);
    if (!image) return path;
    const bytes = Uint8Array.from(atob(image.base64Data), char => char.charCodeAt(0));
    return { id: crypto.randomUUID(), ...(await prepareImage(new Blob([bytes], { type: image.mediaType }))) };
  }));
  return {
    images: read.filter(item => typeof item !== "string"),
    paths: read.filter(item => typeof item === "string"),
  };
}
