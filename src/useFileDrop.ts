import { useEffect, useState, type DragEvent as ReactDragEvent } from "react";

/** A drag of files from outside the app, not one of the app's own chat, tab or card drags. */
const carriesFiles = (transfer: DataTransfer | null): transfer is DataTransfer =>
  !!transfer && Array.from(transfer.types).includes("Files");

export const NOT_AN_IMAGE = "Only images can be dropped here. Use the paperclip to attach other files.";

/** Lets files be dropped on a chat surface. `over` is true while they are held above it. */
export function useFileDrop({ onImages, onRefused, disabled = false }: {
  onImages: (files: File[]) => void;
  /** A dropped file has bytes but no path the agent could read, so only images can be taken. */
  onRefused: () => void;
  disabled?: boolean;
}) {
  const [over, setOver] = useState(false);
  return {
    over: over && !disabled,
    handlers: {
      onDragOver: (event: ReactDragEvent<HTMLElement>) => {
        if (disabled || !carriesFiles(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setOver(true);
      },
      onDragLeave: (event: ReactDragEvent<HTMLElement>) => {
        // Moving onto a child also leaves; only the pointer's place tells the two apart in WebKit.
        const box = event.currentTarget.getBoundingClientRect();
        const inside = event.clientX > box.left && event.clientX < box.right && event.clientY > box.top && event.clientY < box.bottom;
        if (!inside) setOver(false);
      },
      onDrop: (event: ReactDragEvent<HTMLElement>) => {
        setOver(false);
        if (disabled || !carriesFiles(event.dataTransfer)) return;
        event.preventDefault();
        const files = Array.from(event.dataTransfer.files);
        const images = files.filter(file => file.type.startsWith("image/"));
        if (images.length > 0) onImages(images);
        if (images.length < files.length) onRefused();
      },
    },
  };
}

/** A file dropped where nothing takes it would replace the whole app with that file. */
export function useBlockStrayFileDrops(): void {
  useEffect(() => {
    const block = (event: DragEvent) => {
      if (event.defaultPrevented || !carriesFiles(event.dataTransfer)) return;
      event.preventDefault();
      // An editor may still take the drop itself, so its cursor stays.
      const editable = event.target instanceof Element && event.target.closest("[contenteditable='true']");
      if (event.type === "dragover" && !editable) event.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => {
      window.removeEventListener("dragover", block);
      window.removeEventListener("drop", block);
    };
  }, []);
}
