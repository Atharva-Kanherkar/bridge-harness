export type Size = { width: number; height: number };
export type DeviceFrame = { screen: Size; bezel: number; outerRadius: number; innerRadius: number };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function contain(room: Size, aspect: number): Size {
  return room.width / room.height > aspect
    ? { width: Math.max(1, room.height * aspect), height: room.height }
    : { width: room.width, height: Math.max(1, room.width / aspect) };
}

export function fitDeviceFrame(pane: Size, stream: Size): DeviceFrame | null {
  if (pane.width <= 0 || pane.height <= 0 || stream.width <= 0 || stream.height <= 0) return null;
  const aspect = stream.width / stream.height;
  const tablet = aspect > 0.62 && aspect < 1.62;
  const bezelOf = (screen: Size) => {
    const short = Math.min(screen.width, screen.height);
    return tablet ? clamp(short * 0.026, 8, 22) : clamp(short * 0.021, 7, 15);
  };
  let screen = contain(pane, aspect);
  for (let pass = 0; pass < 4; pass++) {
    const around = bezelOf(screen) * 2 + 0.5;
    screen = contain({ width: Math.max(1, pane.width - around), height: Math.max(1, pane.height - around) }, aspect);
  }
  const bezel = bezelOf(screen);
  const short = Math.min(screen.width, screen.height);
  const innerRadius = clamp(short * (tablet ? 0.04 : 0.07), 6, 56);
  return { screen, bezel, outerRadius: innerRadius + bezel, innerRadius };
}
