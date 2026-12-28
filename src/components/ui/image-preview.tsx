import { XIcon } from "lucide-react";
import type React from "react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBackdrop, DialogPortal, DialogPrimitive, DialogTrigger, DialogViewport } from "@/components/ui/dialog";

/** A thumbnail that opens the whole picture over the window, with a close
 *  button above it. Escape and a click outside the picture close it too.
 *  `className` lays out the thumbnail. */
export function ImagePreview({ src, alt, className }: { src: string; alt: string; className?: string }): React.ReactElement {
  return (
    <Dialog>
      <DialogTrigger
        aria-label={`Open ${alt}`}
        className={cn("block cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset", className)}
      >
        <img src={src} alt={alt} className="size-full object-cover" />
      </DialogTrigger>
      <DialogPortal>
        <DialogBackdrop />
        <DialogViewport className="grid-rows-1 place-items-center p-6">
          <DialogPrimitive.Popup
            aria-label={alt}
            data-slot="image-preview"
            className="flex min-w-0 max-w-full flex-col items-end gap-2 outline-none transition-[scale,opacity] duration-200 ease-out-bridge data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0 motion-reduce:transition-none"
          >
            <DialogPrimitive.Close aria-label="Close" render={<Button size="icon" variant="secondary" />}>
              <XIcon />
            </DialogPrimitive.Close>
            <img src={src} alt={alt} className="max-h-[calc(100vh-6rem)] min-w-0 max-w-full rounded-panel border border-border object-contain" />
          </DialogPrimitive.Popup>
        </DialogViewport>
      </DialogPortal>
    </Dialog>
  );
}
