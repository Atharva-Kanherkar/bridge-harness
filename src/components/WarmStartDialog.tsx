import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { friendlyError } from "../errors";
import { warmStartCost, warmStartGain } from "../warmStart";

/**
 * Asked once per ACP agent, the first time a new chat is on it: start the
 * agent while the first message is typed, or not. Either button saves the
 * choice; closing the dialog saves nothing.
 */
export function WarmStartDialog({ name, onChoose, onDismiss }: {
  name: string;
  onChoose: (on: boolean) => Promise<void>;
  onDismiss: () => void;
}) {
  const [busy, setBusy] = useState<"on" | "off">();
  const [error, setError] = useState("");
  const choose = async (on: boolean) => {
    setBusy(on ? "on" : "off");
    setError("");
    try {
      await onChoose(on);
    } catch (caught) {
      setError(friendlyError(caught, "Couldn't save this choice."));
    } finally {
      setBusy(undefined);
    }
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) onDismiss(); }}>
    <DialogContent showCloseButton={!busy} data-testid="warm-start-dialog">
      <DialogHeader>
        <DialogTitle>Start {name} while you type?</DialogTitle>
        <DialogDescription>{warmStartGain(name)}</DialogDescription>
        <DialogDescription>{warmStartCost(name)}</DialogDescription>
        <DialogDescription>You can change this later in Settings, Coding agents.</DialogDescription>
        {error && <p role="alert" className="text-ui text-destructive">{error}</p>}
      </DialogHeader>
      <DialogFooter>
        <Button variant="ghost" loading={busy === "off"} disabled={!!busy} onClick={() => void choose(false)}>Don't start early</Button>
        <Button loading={busy === "on"} disabled={!!busy} onClick={() => void choose(true)}>Start while I type</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
