// Asks why, before a theme is refused, removed or reported.
import { useState } from "react";
import { friendlyError } from "../../errors";
import type { ThemeReportReason } from "../../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select } from "../settings/kit";

const REPORTS: { value: ThemeReportReason; label: string }[] = [
  { value: "stolen", label: "It copies somebody's work" },
  { value: "offensive", label: "Its name is offensive" },
  { value: "misleading", label: "It pretends to be something else" },
  { value: "other", label: "Something else" },
];

export interface Question {
  title: string;
  note: string;
  button: string;
  /** Asks what is wrong too, as a report does. The words are optional then. */
  report?: boolean;
  send: (reason: string, report?: ThemeReportReason) => Promise<void>;
}

export function ReasonDialog({ title, note, button, report, send, onClose }: Question & { onClose: () => void }) {
  const [reason, setReason] = useState("");
  const [kind, setKind] = useState<ThemeReportReason>("stolen");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const press = async () => {
    setBusy(true);
    setProblem("");
    try {
      await send(reason.trim(), report ? kind : undefined);
      onClose();
    } catch (error) {
      setProblem(friendlyError(error, "That did not work."));
      setBusy(false);
    }
  };
  return <Dialog open onOpenChange={next => { if (!next && !busy) onClose(); }}>
    <DialogPopup className="max-w-sm">
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{note}</DialogDescription></DialogHeader>
      <DialogPanel><div className="flex flex-col gap-3">
        {report && <Select label="What is wrong" width="w-full" value={kind} options={REPORTS} onChange={next => setKind(next as ThemeReportReason)} />}
        <Input autoFocus aria-label="Why" placeholder={report ? "Tell us more, if you like" : "Why"} maxLength={300} value={reason} onChange={event => setReason(event.target.value)} />
        {problem && <p role="alert" className="text-meta text-destructive">{problem}</p>}
      </div></DialogPanel>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
        <Button variant={report ? "default" : "destructive"} loading={busy} disabled={busy || (!report && !reason.trim())} onClick={() => void press()}>{button}</Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}
