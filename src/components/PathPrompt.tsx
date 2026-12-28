import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { onPathRequest, type PathRequest } from "../pathPicker";

/** Asks for a path on another machine, whose disk this computer's file dialog
 *  cannot show. */
export function PathPrompt() {
  const [request, setRequest] = useState<PathRequest | null>(null);
  const [value, setValue] = useState("");
  const waiting = useRef<PathRequest | null>(null);
  /** Whoever asked is always answered, also when the question goes away. */
  const answer = (path: string | null) => {
    waiting.current?.answer(path);
    waiting.current = null;
    setRequest(null);
  };
  useEffect(() => {
    const stop = onPathRequest(next => {
      answer(null);
      waiting.current = next;
      setValue("");
      setRequest(next);
    });
    return () => { stop(); answer(null); };
  }, []);
  return (
    <Dialog open={request !== null} onOpenChange={open => { if (!open) answer(null); }}>
      <DialogContent className="max-w-md">
        <form className="contents" onSubmit={event => { event.preventDefault(); answer(value.trim() || null); }}>
          <DialogHeader>
            <DialogTitle>{request?.title}</DialogTitle>
            <DialogDescription>{request?.hint}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Input mono autoFocus autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-label={request?.hint} value={value} onChange={event => setValue(event.target.value)} />
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button type="button" variant="ghost" onClick={() => answer(null)}>Cancel</Button>
            <Button type="submit" disabled={!value.trim()}>Add</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
