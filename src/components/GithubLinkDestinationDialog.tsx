import { Dialog, DialogPopup } from "@/components/ui/dialog";
import { ExternalLink, PanelRight } from "lucide-react";
import { Button } from "@/components/ui/button";

export type GithubLinkDestinationDialogProps = {
  subject: string;
  repository: string;
  url: string;
  onOpenInline: () => void;
  onOpenInBrowser: () => void;
  onCancel: () => void;
};

export function GithubLinkDestinationDialog({
  subject,
  repository,
  url,
  onOpenInline,
  onOpenInBrowser,
  onCancel,
}: GithubLinkDestinationDialogProps) {
  return <Dialog open onOpenChange={next => { if (!next) onCancel(); }}>
    <DialogPopup showCloseButton={false} aria-label="Open GitHub link" className="max-w-md">
      <div className="p-5">
      <p className="text-xs text-muted-foreground">Open this in</p>
      <p className="mt-1 text-message font-medium leading-snug text-foreground">{subject}</p>
      <p className="mt-0.5 font-mono text-caption text-muted-foreground">{repository}</p>
      <p className="mt-3 break-all font-mono text-caption leading-relaxed text-muted-foreground">{url}</p>

      <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:justify-end">
        <Button variant="outline" size="default"
          onClick={onOpenInBrowser}
        >
          <ExternalLink size={13} aria-hidden="true" />
          Open in browser
        </Button>
        <Button variant="default" size="default"
          autoFocus
          onClick={onOpenInline}
        >
          <PanelRight size={13} aria-hidden="true" />
          Open in Bridge
        </Button>
      </div>
      </div>
    </DialogPopup>
  </Dialog>;
}
