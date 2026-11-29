import { afterEach, describe, expect, it } from "vitest";
import { forgetView, holdView, isRetained, reportView, resetRetention, RETAINED_VIEWS, subscribeRetention } from "./retention";

afterEach(() => resetRetention());

/** A view that came near and then scrolled away. */
const seen = (key: string) => { reportView(key, true); reportView(key, false); };
/** Views mounted at this moment: retained off screen (none of these is near). */
const mounted = (keys: string[]) => keys.filter(isRetained).length;

describe("personal view retention", () => {
  it("a view stays live while near and after it scrolls away", () => {
    reportView("a", true);
    expect(isRetained("a")).toBe(true);
    reportView("a", false);
    expect(isRetained("a")).toBe(true);
  });

  it("a view that was never near is not tracked", () => {
    reportView("never", false);
    expect(isRetained("never")).toBe(false);
  });

  it(`only the ${RETAINED_VIEWS} most recently seen offscreen views stay live`, () => {
    const keys = Array.from({ length: RETAINED_VIEWS + 3 }, (_, index) => `v${index}`);
    keys.forEach(seen);
    const live = keys.filter(isRetained);
    expect(live).toEqual(keys.slice(-RETAINED_VIEWS));
    expect(mounted(keys), "bounded however many views a chat shows").toBe(RETAINED_VIEWS);
  });

  it("a near view never counts against the offscreen limit", () => {
    reportView("reading", true);
    const old = Array.from({ length: RETAINED_VIEWS + 2 }, (_, index) => `old${index}`);
    old.forEach(seen);
    expect(isRetained("reading")).toBe(true);
    expect(old.filter(isRetained)).toEqual(old.slice(-RETAINED_VIEWS));
    // Leaving now makes it the most recent offscreen view, and the oldest
    // retained one makes room.
    reportView("reading", false);
    expect(isRetained("reading")).toBe(true);
    expect(old.filter(isRetained)).toEqual(old.slice(-(RETAINED_VIEWS - 1)));
  });

  it("a held view is never released; when its last hold ends off screen it counts as just seen", () => {
    reportView("waiting", true);
    holdView("waiting", 1);
    holdView("waiting", 1);
    reportView("waiting", false);
    Array.from({ length: RETAINED_VIEWS * 2 }, (_, index) => `other${index}`).forEach(seen);
    expect(isRetained("waiting"), "held past the limit").toBe(true);
    holdView("waiting", -1);
    expect(isRetained("waiting"), "one call still waits").toBe(true);
    Array.from({ length: RETAINED_VIEWS }, (_, index) => `meanwhile${index}`).forEach(seen);
    holdView("waiting", -1);
    expect(isRetained("waiting"), "seen just now").toBe(true);
    Array.from({ length: RETAINED_VIEWS }, (_, index) => `later${index}`).forEach(seen);
    expect(isRetained("waiting")).toBe(false);
  });

  it("a call that settles after its view is gone changes nothing", () => {
    seen("closed");
    holdView("closed", 1);
    forgetView("closed");
    holdView("closed", -1);
    expect(isRetained("closed")).toBe(false);
  });

  it("a released view comes back only when it is near again", () => {
    seen("first");
    Array.from({ length: RETAINED_VIEWS }, (_, index) => `next${index}`).forEach(seen);
    expect(isRetained("first")).toBe(false);
    forgetView("next0");
    forgetView("next1");
    expect(isRetained("first"), "room off screen does not remount a released view").toBe(false);
    reportView("first", true);
    expect(isRetained("first")).toBe(true);
  });

  it("forgetting a view frees its place and tells subscribers", () => {
    let changes = 0;
    const off = subscribeRetention(() => { changes += 1; });
    seen("gone");
    forgetView("gone");
    expect(isRetained("gone")).toBe(false);
    expect(changes).toBeGreaterThan(0);
    const before = changes;
    forgetView("gone");
    expect(changes, "forgetting twice changes nothing").toBe(before);
    off();
  });
});
