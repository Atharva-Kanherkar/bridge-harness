// The picture of the theme that is being made: which one, where it sits and how
// much of it shows. Everything is drawn on Bridge itself while it changes.
import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ImagePlus, Pipette, Trash2 } from "lucide-react";
import { errorMessage, friendlyError } from "../../errors";
import type { EditorState, ThemeEditorStore } from "../../themes/editor";
import { colorsOf, keepPicture, newPicture, PICTURE_TYPES, PictureRefused, pixelsOf } from "../../themes/ownPicture";
import { usePicture } from "../../themes/pictures";
import type { ThemePicture } from "../../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Slider } from "@/components/ui/slider";

const percent = (value: number) => Math.round(Math.min(100, Math.max(0, value)));

/** The picture, small, with the spot that stays in view when the window cuts it. */
function Spot({ picture, onMove, onEnd }: { picture: ThemePicture; onMove: (x: number, y: number) => void; onEnd: () => void }) {
  const url = usePicture(picture.id, true);
  const pointer = useRef<number | null>(null);
  const at = (event: PointerEvent<HTMLElement>) => {
    if (pointer.current !== event.pointerId) return;
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width && box.height) onMove(percent(((event.clientX - box.left) / box.width) * 100), percent(((event.clientY - box.top) / box.height) * 100));
  };
  const stop = (event: PointerEvent<HTMLElement>) => { if (pointer.current === event.pointerId) { pointer.current = null; onEnd(); } };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.shiftKey ? 10 : 2;
    const [x, y] = event.key === "ArrowRight" ? [step, 0] : event.key === "ArrowLeft" ? [-step, 0] : event.key === "ArrowDown" ? [0, step] : event.key === "ArrowUp" ? [0, -step] : [0, 0];
    if (!x && !y) return;
    event.preventDefault();
    onMove(percent(picture.x + x), percent(picture.y + y));
  };
  if (!url) return <Skeleton className="h-36 rounded-control" />;
  return <div role="slider" tabIndex={0} aria-label="Part of the picture that stays in view" aria-valuemin={0} aria-valuemax={100} aria-valuenow={picture.x}
    aria-valuetext={`${picture.x}% from the left, ${picture.y}% from the top`} onKeyDown={onKeyDown} onKeyUp={onEnd}
    onPointerDown={event => {
      if (event.button !== 0) return;
      event.preventDefault();
      pointer.current = event.pointerId;
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.focus({ preventScroll: true });
      at(event);
    }}
    onPointerMove={at} onPointerUp={stop} onPointerCancel={stop}
    className="relative h-36 cursor-crosshair touch-none overflow-hidden rounded-control border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring">
    <img alt="" draggable={false} src={url} className="pointer-events-none size-full object-fill" />
    <span className="pointer-events-none absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-md ring-1 ring-foreground/40" style={{ left: `${picture.x}%`, top: `${picture.y}%` }} />
  </div>;
}

export function PictureFields({ editor, state }: { editor: ThemeEditorStore; state: EditorState }) {
  const { theme, half } = state;
  const picture = theme.picture ?? null;
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<"add" | "colors" | null>(null);
  const [problem, setProblem] = useState("");

  const run = async (what: "add" | "colors", work: () => Promise<void>, fallback: string) => {
    setBusy(what);
    setProblem("");
    try {
      await work();
    } catch (error) {
      setProblem(error instanceof PictureRefused ? errorMessage(error) : friendlyError(error, fallback));
    } finally {
      setBusy(null);
    }
  };
  const add = (chosen: File) => run("add", async () => {
    const { id, pixels } = await keepPicture(chosen);
    editor.setPicture(picture ? { ...picture, id, x: 50, y: 50 } : newPicture(id));
    // The first picture brings its colors. Another one leaves the colors that were made since.
    if (!picture) editor.setTwoColors(colorsOf(pixels, half));
  }, "Couldn't add this picture.");
  const takeColors = () => run("colors", async () => {
    const pixels = picture && await pixelsOf(picture.id);
    if (!pixels) throw new PictureRefused("This picture is no longer in Bridge. Choose another one.");
    editor.setTwoColors(colorsOf(pixels, half));
  }, "Couldn't read this picture's colors.");
  const change = (next: Partial<ThemePicture>, dragged = true) => { if (picture) editor.setPicture({ ...picture, ...next }, dragged); };
  const rest = () => change({}, false);

  const slider = (label: string, field: "dim" | "blur" | "solid", more: { max?: number; unit?: string } = {}) => picture && <label className="flex items-center gap-3 py-1 text-ui text-foreground">
    <span className="w-20 shrink-0">{label}</span>
    <Slider label={label} value={picture[field]} {...more} onSlide={value => change({ [field]: value })} onSettle={rest} />
    <span className="w-10 shrink-0 text-right text-meta text-foreground/65 tabular-nums">{picture[field]}{more.unit ?? "%"}</span>
  </label>;

  return <section aria-label="Picture">
    <h3 className="pb-1.5 text-meta font-medium text-foreground/65">Picture</h3>
    {picture && <div className="space-y-2">
      <Spot picture={picture} onMove={(x, y) => change({ x, y })} onEnd={rest} />
      <div>
        {slider(half === "dark" ? "Darker" : "Lighter", "dim")}
        {slider("Blur", "blur", { max: 40, unit: "px" })}
        {slider("Panels", "solid")}
      </div>
      <p className="text-meta text-foreground/65">Where the picture is {half === "dark" ? "bright" : "dark"}, Bridge covers more of it behind text.</p>
    </div>}
    <div className="flex flex-wrap items-center gap-2 pt-1.5">
      <Button variant="outline" size="compact" loading={busy === "add"} disabled={!!busy} onClick={() => file.current?.click()}><ImagePlus aria-hidden="true" />{picture ? "Change" : "Add a picture"}</Button>
      {picture && <Button variant="outline" size="compact" loading={busy === "colors"} disabled={!!busy} onClick={() => void takeColors()}><Pipette aria-hidden="true" />Use its colors</Button>}
      {picture && <Button variant="ghost" size="compact" disabled={!!busy} onClick={() => editor.setPicture(null)}><Trash2 aria-hidden="true" />Remove</Button>}
      <input ref={file} type="file" accept={PICTURE_TYPES} className="hidden" aria-label="Choose a picture" onChange={event => {
        const chosen = event.target.files?.[0];
        event.target.value = "";
        if (chosen) void add(chosen);
      }} />
    </div>
    {problem && <p role="alert" className="pt-1.5 text-meta text-destructive">{problem}</p>}
  </section>;
}
