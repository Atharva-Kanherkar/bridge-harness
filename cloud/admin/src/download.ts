/** How long the file's URL outlives the click: WebKit starts the download later. */
const RELEASE_AFTER_MS = 1_000;

/** Save a file the browser already holds, then let it go once the download has started. */
export function saveFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), RELEASE_AFTER_MS);
}
