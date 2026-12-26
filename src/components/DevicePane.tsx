import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Camera, ChevronLeft, Circle, Power, RotateCw, Smartphone, Square, Volume1, Volume2 } from "lucide-react";
import { bridgeApi } from "../api";
import { canPlayDeviceVideo, VIDEO_UNSUPPORTED } from "../device/deviceConnection";
import { friendlyError } from "../errors";
import type { DeviceInfo, DeviceList } from "../protocol/generated/protocol";
import { DeviceScreen, type DeviceScreenHandle } from "./DeviceScreen";
import { Button } from "./ui/button";
import { MoreMenu } from "./ui/more-menu";
import { PaneState } from "./ui/pane";
import { RowButton } from "./ui/row";
import { SkeletonRows } from "./ui/skeleton";

const LIST_EVERY_MS = 5000;

/** The device each chat had open, so leaving the pane and coming back keeps it. */
const openIn = new Map<string, DeviceInfo>();

/** Emulator names cannot hold spaces, so people write Pixel_8. */
export function deviceLabel(device: Pick<DeviceInfo, "name">): string {
  return device.name.replaceAll("_", " ");
}

function deviceFacts(device: DeviceInfo): string {
  if (device.needsApproval) return "Allow USB debugging on the phone";
  const kind = device.kind === "physical" ? "Phone" : "Emulator";
  return [device.osVersion ? `Android ${device.osVersion}` : kind, device.running ? "Running" : "Off"].join(" · ");
}

export function DevicePane({ sessionId, visible, onAttachPicture }: {
  sessionId: string;
  visible: boolean;
  onAttachPicture: (file: File) => void;
}) {
  const [chosen, setChosen] = useState<DeviceInfo | undefined>(() => openIn.get(sessionId));
  const choose = useCallback((device: DeviceInfo | undefined) => {
    if (device) openIn.set(sessionId, device);
    else openIn.delete(sessionId);
    setChosen(device);
  }, [sessionId]);
  if (!canPlayDeviceVideo()) return <PaneState icon={Smartphone} title="Devices aren't available here">{VIDEO_UNSUPPORTED}</PaneState>;
  return chosen
    ? <LiveDevice key={chosen.device} device={chosen} visible={visible} onBack={() => choose(undefined)} onAttachPicture={onAttachPicture} />
    : <DevicePicker visible={visible} onChoose={choose} />;
}

function DevicePicker({ visible, onChoose }: { visible: boolean; onChoose: (device: DeviceInfo) => void }) {
  const [list, setList] = useState<DeviceList>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!visible) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = () => bridgeApi.listDevices().then(
      next => { if (current) { setList(next); setError(""); } },
      reason => { if (current) setError(friendlyError(reason, "Couldn't look for devices.")); },
    ).finally(() => { if (current) timer = setTimeout(read, LIST_EVERY_MS); });
    void read();
    return () => { current = false; clearTimeout(timer); };
  }, [visible]);

  if (error && !list) return <PaneState role="alert" icon={Smartphone} title="Couldn't look for devices">{error}</PaneState>;
  if (!list) return <div className="p-3"><SkeletonRows label="Looking for devices" rows={3} lead="dot" meta={false} /></div>;
  if (list.sdkMissing) return <PaneState icon={Smartphone} title="Android SDK not found">{list.sdkMissing}</PaneState>;
  if (!list.devices.length) return <PaneState icon={Smartphone} title="No Android devices">Create an emulator in Android Studio, or connect a phone with USB debugging on.</PaneState>;
  return <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2" role="list" aria-label="Android devices">
    {list.devices.map(device => <div key={device.device} role="listitem">
      <RowButton disabled={device.needsApproval} onClick={() => onChoose(device)} className="w-full">
        <Smartphone size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-left">{deviceLabel(device)}</span>
        <span className="shrink-0 text-caption text-muted-foreground">{deviceFacts(device)}</span>
      </RowButton>
    </div>)}
  </div>;
}

function LiveDevice({ device, visible, onBack, onAttachPicture }: {
  device: DeviceInfo;
  visible: boolean;
  onBack: () => void;
  onAttachPicture: (file: File) => void;
}) {
  const name = deviceLabel(device);
  const screen = useRef<DeviceScreenHandle>(null);
  const [stream, setStream] = useState<{ device: string; streamUrl: string }>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [stopping, setStopping] = useState(false);
  // Video runs only while it can be seen. The device stays on. Opening one
  // that is shutting down would start it again.
  useEffect(() => {
    if (!visible || stopping) return;
    let current = true;
    void bridgeApi.openDevice(device.device).then(
      opened => { if (current) setStream(opened); },
      reason => { if (current) setError(friendlyError(reason, `Couldn't open ${name}.`)); },
    );
    return () => { current = false; setStream(undefined); setError(""); };
  }, [visible, stopping, device.device, name, attempt]);

  const press = (button: string) => () => { screen.current?.send({ type: "press", name: button }); };
  const off = !stream || stopping;
  return <div className="flex h-full min-w-0 flex-col bg-background picture:bg-transparent">
    <div className="flex min-h-9 shrink-0 items-center gap-1 border-b border-border py-1 pl-1.5 pr-2">
      <Button variant="ghost" size="icon-compact" aria-label="All devices" tooltip="All devices" onClick={onBack}><ArrowLeft /></Button>
      <span className="min-w-0 flex-1 truncate text-ui font-medium">{name}</span>
      <Button variant="ghost" size="icon-compact" aria-label="Back" tooltip="Back" disabled={off} onClick={press("back")}><ChevronLeft /></Button>
      <Button variant="ghost" size="icon-compact" aria-label="Home" tooltip="Home" disabled={off} onClick={press("home")}><Circle /></Button>
      <Button variant="ghost" size="icon-compact" aria-label="Recent apps" tooltip="Recent apps" disabled={off} onClick={press("recents")}><Square /></Button>
      <Button variant="ghost" size="icon-compact" aria-label="Rotate" tooltip="Rotate" disabled={off} onClick={() => screen.current?.send({ type: "rotate" })}><RotateCw /></Button>
      <Button variant="ghost" size="icon-compact" aria-label="Add screenshot to message" tooltip="Add screenshot to message" disabled={off} onClick={() => void screen.current?.picture().then(onAttachPicture, () => {})}><Camera /></Button>
      <MoreMenu size="icon-compact" label={`More for ${name}`} actions={[
        { label: "Volume up", icon: Volume2, disabled: off, onSelect: press("volume_up") },
        { label: "Volume down", icon: Volume1, disabled: off, onSelect: press("volume_down") },
        { label: "Lock or wake", icon: Power, disabled: off, onSelect: press("power") },
        device.kind === "emulator" && { label: "Shut down", destructive: true, disabled: off, onSelect: () => {
          if (!stream) return;
          setStopping(true);
          void bridgeApi.shutDownDevice(stream.device).then(onBack, reason => { setStopping(false); setError(friendlyError(reason, `Couldn't shut down ${name}.`)); });
        } },
      ]} />
    </div>
    {stopping
      ? <p role="status" className="p-3 text-center text-caption text-muted-foreground">Shutting down {name}.</p>
      : error
      ? <PaneState role="alert" icon={Smartphone} title={`${name} isn't connected`} action={<Button variant="outline" size="compact" onClick={() => setAttempt(count => count + 1)}>Reconnect</Button>}>{error}</PaneState>
      : <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
        {!stream && !device.running && <p role="status" className="text-center text-caption text-muted-foreground">Starting {name}. This can take a minute.</p>}
        <DeviceScreen key={stream?.streamUrl ?? "starting"} ref={screen} name={name} streamUrl={stream?.streamUrl} onEnd={setError} />
      </div>}
  </div>;
}
