import { useMemo, useRef, useState } from "react";
import { Copy, Image as ImageIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { friendlyError } from "../../errors";
import { harnessLabel } from "../../utils";
import type { AdapterDescriptor, Harness } from "../../types";
import type { BenchRun } from "../../protocol/generated/protocol";
import { shareCard, shareText, type ShareCard } from "../../bench";

const COPIED_MS = 1_600;

/** The summary a person can show others. Everything on it comes from
 *  `shareCard`, which reads no title, path, code or error. */
export function BenchShareDialog({ open, onClose, run, adapters }: { open: boolean; onClose: () => void; run: BenchRun; adapters: AdapterDescriptor[] }) {
  const card = useMemo(() => shareCard(run, adapters, harness => harnessLabel(harness as Harness)), [run, adapters]);
  const [copied, setCopied] = useState<"text" | "image">();
  const [error, setError] = useState<string>();
  const figure = useRef<HTMLElement>(null);
  const copy = async (what: "text" | "image") => {
    setError(undefined);
    try {
      if (what === "text") await navigator.clipboard.writeText(shareText(card));
      // The promise goes in unawaited: WebKit only takes an image inside the click.
      else await navigator.clipboard.write([new ClipboardItem({ "image/png": cardImage(card, figure.current!) })]);
      setCopied(what);
      setTimeout(() => setCopied(undefined), COPIED_MS);
    } catch (cause) {
      setError(friendlyError(cause, what === "text" ? "Couldn't copy the summary." : "Couldn't copy the image."));
    }
  };
  return <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
    <DialogPopup className="max-w-lg">
      <DialogHeader>
        <DialogTitle>Share this benchmark</DialogTitle>
        <DialogDescription>The card has the model and the totals. It has none of your code, file names or chat titles. Nothing is uploaded.</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <figure ref={figure} data-share-card="" className="rounded-panel border border-foreground/12 bg-background p-6">
          <figcaption className="flex justify-between gap-4 text-meta text-foreground/65"><span>Bridge Bench</span><span>{card.date}</span></figcaption>
          <p className="mt-5 font-display text-title font-semibold tracking-tight text-foreground wrap-anywhere">{card.model}</p>
          <p className="mt-0.5 text-ui text-foreground/70">{card.subline}</p>
          <p className="mt-5 font-display text-title font-semibold tracking-tight text-foreground tabular-nums">{card.headline}</p>
          <dl className="mt-4 text-ui">{card.facts.map(fact => <div key={fact.label} className="flex justify-between gap-4 border-t border-foreground/8 py-1.5"><dt className="text-foreground/70">{fact.label}</dt><dd className="text-foreground tabular-nums">{fact.value}</dd></div>)}</dl>
          <p className="mt-4 text-meta text-foreground/65">{card.note}</p>
        </figure>
        {error && <p role="alert" className="mt-3 text-meta text-destructive">{error}</p>}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={() => void copy("image")}><ImageIcon aria-hidden="true" />{copied === "image" ? "Copied" : "Copy image"}</Button>
        <Button onClick={() => void copy("text")}><Copy aria-hidden="true" />{copied === "text" ? "Copied" : "Copy text"}</Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}

const WIDTH = 1200, MARGIN = 80;

/** Quiet text and rules are the card's ink at these strengths, as on screen. */
const QUIET = 0.65, RULE = 0.12;

/** The card as a picture, in the font and colours `from` has on screen. */
async function cardImage(card: ShareCard, from: HTMLElement): Promise<Blob> {
  await document.fonts?.ready;
  const canvas = document.createElement("canvas");
  const height = 520 + card.facts.length * 56;
  canvas.width = WIDTH;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This window cannot draw the card.");
  const styles = getComputedStyle(from);
  const ink = styles.getPropertyValue("--foreground").trim(), family = styles.fontFamily || "sans-serif";
  const write = (text: string, x: number, y: number, size: number, { strength = 1, weight = 400, align = "left" }: { strength?: number; weight?: number; align?: CanvasTextAlign } = {}) => {
    context.font = `${weight} ${size}px ${family}`;
    context.globalAlpha = strength;
    context.textAlign = align;
    context.fillText(text, x, y, WIDTH - MARGIN * 2);
  };
  context.fillStyle = styles.getPropertyValue("--background").trim();
  context.fillRect(0, 0, WIDTH, height);
  context.fillStyle = ink;
  write("Bridge Bench", MARGIN, 100, 26, { strength: QUIET });
  write(card.date, WIDTH - MARGIN, 100, 26, { strength: QUIET, align: "right" });
  write(card.model, MARGIN, 190, 56, { weight: 600 });
  write(card.subline, MARGIN, 234, 28, { strength: QUIET });
  write(card.headline, MARGIN, 330, 56, { weight: 600 });
  card.facts.forEach((fact, at) => {
    const y = 400 + at * 56;
    context.globalAlpha = RULE;
    context.fillRect(MARGIN, y - 36, WIDTH - MARGIN * 2, 1);
    write(fact.label, MARGIN, y, 28, { strength: QUIET });
    write(fact.value, WIDTH - MARGIN, y, 28, { weight: 500, align: "right" });
  });
  write(card.note, MARGIN, height - 70, 22, { strength: QUIET });
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("This window cannot draw the card.")), "image/png"));
}
