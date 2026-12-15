import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { OrgView } from "./Console";

/**
 * "Ask in Bridge" (#1438): a question about the organization's agent usage,
 * copied for a Bridge chat. There the person's own agent answers it with the
 * `bridge-org` tools, which read this organization with the access the person
 * has here. Bridge registers no URL scheme with the OS, so the console cannot
 * open the chat itself; the person pastes it.
 */
export function askPrompt(orgName: string, question: string): string {
  return `Using the bridge-org tools, answer this about ${orgName}: ${question.trim()}\nShow the rows you used, and say what my access could not see.`;
}

const EXAMPLE = "Who hit Claude limits three weeks running?";

export function AskInBridge({ org }: { org: OrgView }) {
  const [open, setOpen] = useState(false);
  const [question, setQuestion] = useState("");
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);

  const close = () => {
    setOpen(false);
    setCopied(false);
    setFailed(false);
  };
  const copy = () => {
    setFailed(false);
    const written = navigator.clipboard?.writeText(askPrompt(org.name, question));
    if (!written) {
      setFailed(true);
      return;
    }
    void written.then(
      () => setCopied(true),
      () => setFailed(true),
    );
  };

  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        Ask in Bridge
      </Button>
      <Dialog open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Ask in Bridge</DialogTitle>
            <DialogDescription>
              Ask anything about {org.name}'s agent usage. Copy the question into a new Bridge chat: your agent answers from this organization's data,
              with the access you have here, and shows the rows it used.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-2">
            <Label htmlFor="ask-in-bridge-question">Question</Label>
            <Input
              id="ask-in-bridge-question"
              value={question}
              placeholder={EXAMPLE}
              onChange={(event) => {
                setQuestion(event.target.value);
                setCopied(false);
              }}
            />
            {failed ? (
              <p role="alert" className="text-meta text-destructive-foreground">
                The browser would not copy. Select the question and copy it yourself.
              </p>
            ) : copied ? (
              <p role="status" className="text-meta text-muted-foreground">
                Copied. Paste it into a new chat in Bridge.
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={close}>
              Close
            </Button>
            <Button type="button" disabled={question.trim() === ""} onClick={copy}>
              {copied ? "Copied" : "Copy for Bridge"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
