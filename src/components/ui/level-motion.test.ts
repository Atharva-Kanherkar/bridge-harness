import { describe, expect, it } from "vitest";
import { KNOB_RADIUS, nearestStop, reachesSocket, SOCKET_WIDTH, stopPosition } from "./level-motion";

const plain = { width: 272, stops: 5, socket: false };
const gated = { width: 272, stops: 5, socket: true };

describe("level slider geometry", () => {
  it("spreads the stops from one knob's radius to the other end", () => {
    expect(stopPosition(plain, 0)).toBe(KNOB_RADIUS);
    expect(stopPosition(plain, 4)).toBe(272 - KNOB_RADIUS);
    expect(stopPosition(gated, 4)).toBe(272 - SOCKET_WIDTH - KNOB_RADIUS);
  });

  it("parks a level that is not on the ladder, and a ladder of one, at the start", () => {
    expect(stopPosition(plain, -1)).toBe(KNOB_RADIUS);
    expect(stopPosition({ ...plain, stops: 1 }, 0)).toBe(KNOB_RADIUS);
    expect(nearestStop({ ...plain, stops: 1 }, 200)).toBe(0);
  });

  it.each([plain, gated])("lands a pointer on the stop it is over, and never past either end", track => {
    for (let stop = 0; stop < track.stops; stop++) expect(nearestStop(track, stopPosition(track, stop) + 5)).toBe(stop);
    expect(nearestStop(track, -400)).toBe(0);
    expect(nearestStop(track, 4000)).toBe(4);
  });

  it("takes hold of the socket only well past the last stop, and only where there is one", () => {
    const last = stopPosition(gated, 4);
    expect(reachesSocket(gated, last + 10)).toBe(false);
    expect(reachesSocket(gated, last + 20)).toBe(true);
    expect(reachesSocket(plain, 4000)).toBe(false);
  });
});
