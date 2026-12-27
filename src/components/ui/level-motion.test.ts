import { describe, expect, it } from "vitest";
import { END, nearestStop, stopPosition, withinTrack } from "./level-motion";

const track = { width: 272, stops: 5 };

describe("level slider geometry", () => {
  it("spreads the stops so the thumb fits inside both ends", () => {
    expect(stopPosition(track, 0)).toBe(END);
    expect(stopPosition(track, 4)).toBe(272 - END);
  });

  it("parks a level that is not on the ladder, and a ladder of one, at the start", () => {
    expect(stopPosition(track, -1)).toBe(END);
    expect(stopPosition({ ...track, stops: 1 }, 0)).toBe(END);
    expect(nearestStop({ ...track, stops: 1 }, 200)).toBe(0);
  });

  it("lands a pointer on the stop it is over, and never past either end", () => {
    for (let stop = 0; stop < track.stops; stop++) expect(nearestStop(track, stopPosition(track, stop) + 5)).toBe(stop);
    expect(nearestStop(track, -400)).toBe(0);
    expect(nearestStop(track, 4000)).toBe(4);
  });

  it("keeps the thumb inside the track", () => {
    expect(withinTrack(track, -50)).toBe(END);
    expect(withinTrack(track, 100)).toBe(100);
    expect(withinTrack(track, 4000)).toBe(272 - END);
  });
});
