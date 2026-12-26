import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { DeviceConnection, screenPicture } from "../device/deviceConnection";
import { fitDeviceFrame, type Size } from "../device/deviceFrame";
import { toScreenPoint, toWheelDrag, WheelFinger, type TouchPoint } from "../device/deviceGestures";
import { keyInput, type DeviceInput } from "../device/deviceKeys";
import { useLatest } from "../useLatest";
import { Skeleton, SkeletonRegion } from "./ui/skeleton";
import { Textarea } from "./ui/textarea";

export type DeviceScreenHandle = { send: (input: DeviceInput) => boolean; picture: () => Promise<File> };

/** The size a screen is drawn at until its first frame says otherwise. */
const UPRIGHT: Size = { width: 9, height: 19.5 };

/**
 * One live device: its picture in a plain body, with the pointer as a finger
 * and the keyboard typed into it while it has focus.
 */
export const DeviceScreen = forwardRef<DeviceScreenHandle, {
  name: string;
  /** Absent while the device starts: the body is drawn empty. */
  streamUrl?: string;
  onEnd: (message: string) => void;
}>(function DeviceScreen({ name, streamUrl, onEnd }, ref) {
  const pane = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const connection = useRef<DeviceConnection | null>(null);
  const finger = useRef<{ id: number; at: TouchPoint } | null>(null);
  const [room, setRoom] = useState<Size>({ width: 0, height: 0 });
  const [picture, setPicture] = useState<Size | null>(null);
  const ended = useLatest(onEnd);

  const send = useCallback((input: DeviceInput) => connection.current?.send(input) ?? false, []);
  const touch = useCallback((point: TouchPoint) => send({ type: "touch", ...point }), [send]);
  const wheel = useMemo(() => new WheelFinger(touch), [touch]);
  useImperativeHandle(ref, () => ({
    send,
    picture: () => canvas.current ? screenPicture(canvas.current) : Promise.reject(new Error("Nothing is on screen yet.")),
  }), [send]);

  useEffect(() => {
    const element = pane.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setRoom({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!streamUrl || !canvas.current) return;
    const live = new DeviceConnection(streamUrl, canvas.current, { onSize: setPicture, onEnd: message => ended.current(message) });
    connection.current = live;
    return () => {
      wheel.release();
      finger.current = null;
      live.close();
      connection.current = null;
    };
  }, [streamUrl, ended, wheel]);

  // React's wheel listener is passive, so it cannot keep the pane still.
  useEffect(() => {
    const element = screen.current;
    if (!element) return;
    const scroll = (event: WheelEvent) => {
      event.preventDefault();
      const drag = finger.current ? null : toWheelDrag(event, element.getBoundingClientRect());
      if (drag) wheel.queue(drag);
    };
    element.addEventListener("wheel", scroll, { passive: false });
    return () => element.removeEventListener("wheel", scroll);
  }, [wheel]);

  const move = (event: ReactPointerEvent, phase: "move" | "end") => {
    if (finger.current?.id !== event.pointerId) return;
    const at = toScreenPoint(event, event.currentTarget.getBoundingClientRect(), true) ?? finger.current.at;
    finger.current = phase === "end" ? null : { id: event.pointerId, at: { ...at, phase } };
    touch({ x: at.x, y: at.y, phase });
  };
  // Text an input method inserts. A plain key never gets here: it was sent
  // and cancelled on the way down.
  const commit = (field: HTMLTextAreaElement) => {
    const text = field.value;
    field.value = "";
    if (text) send({ type: "text", text });
  };

  // The field is invisible, so its caret cannot show where the keyboard is. A
  // ring does, only when the keyboard brought focus here.
  const clicking = useRef(false);
  const [tabbed, setTabbed] = useState(false);

  const frame = fitDeviceFrame(room, picture ?? UPRIGHT);
  return <div ref={pane} className="grid min-h-0 flex-1 place-items-center overflow-hidden">
    <div
      className="shrink-0 bg-foreground/85 shadow-float dark:bg-foreground/14"
      style={{ padding: frame?.bezel, borderRadius: frame?.outerRadius, visibility: frame ? undefined : "hidden" }}
    >
      <div
        ref={screen}
        role="application"
        aria-label={`${name} screen. Click to type into it, Escape to stop.`}
        className="relative touch-none select-none overflow-hidden bg-black"
        style={{ width: frame?.screen.width, height: frame?.screen.height, borderRadius: frame?.innerRadius }}
        onPointerDown={event => {
          if (event.button !== 0 || finger.current) return;
          const at = toScreenPoint(event, event.currentTarget.getBoundingClientRect());
          if (!at) return;
          // Focus moves to the keyboard field, not to the pressed element.
          event.preventDefault();
          clicking.current = true;
          keyboard.current?.focus({ preventScroll: true });
          clicking.current = false;
          setTabbed(false);
          wheel.release();
          if (!touch({ ...at, phase: "begin" })) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          finger.current = { id: event.pointerId, at: { ...at, phase: "begin" } };
        }}
        onPointerMove={event => move(event, "move")}
        onPointerUp={event => move(event, "end")}
        onPointerCancel={event => move(event, "end")}
      >
        <canvas ref={canvas} className="pointer-events-none size-full" />
        {!picture && <div className="absolute inset-0 opacity-20"><SkeletonRegion label={`Starting ${name}`} className="size-full"><Skeleton className="size-full" /></SkeletonRegion></div>}
        {/* Holds focus so input methods compose; each committed text is sent once. */}
        <div className="pointer-events-none absolute bottom-0 left-0 size-px overflow-hidden opacity-0"><Textarea
          ref={keyboard}
          unstyled
          size="bare"
          aria-label={`Type into ${name}`}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          onFocus={() => setTabbed(!clicking.current)}
          onBlur={() => setTabbed(false)}
          onKeyDown={event => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              event.stopPropagation();
              event.currentTarget.blur();
              return;
            }
            const input = keyInput(event.nativeEvent);
            if (!input) return;
            event.preventDefault();
            event.stopPropagation();
            send(input);
          }}
          onInput={event => { if (!(event.nativeEvent as InputEvent).isComposing) commit(event.currentTarget); }}
          onCompositionEnd={event => commit(event.currentTarget)}
          onPaste={event => {
            event.preventDefault();
            const text = event.clipboardData.getData("text");
            if (text) send({ type: "text", text });
          }}
        /></div>
        {tabbed && <span aria-hidden="true" data-slot="keyboard-focus" className="pointer-events-none absolute inset-0 ring-2 ring-inset ring-ring" style={{ borderRadius: frame?.innerRadius }} />}
      </div>
    </div>
  </div>;
});
