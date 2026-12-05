// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { DEVICE_KEY, deviceId, forgetDevice } from "./device";

afterEach(() => sessionStorage.clear());

describe("console device id", () => {
  it("stays the same for one user in the tab and changes for another", () => {
    const ada = deviceId("user_ada");
    expect(ada).toMatch(/^web_[0-9a-f]{24}$/);
    expect(deviceId("user_ada")).toBe(ada);
    const cy = deviceId("user_cy");
    expect(cy).not.toBe(ada);
    expect(deviceId("user_cy")).toBe(cy);
    forgetDevice();
    expect(sessionStorage.getItem(DEVICE_KEY)).toBeNull();
    expect(deviceId("user_cy")).not.toBe(cy);
  });

  it("replaces anything in storage it did not write", () => {
    for (const junk of ["web_0123456789abcdef01234567", "{", JSON.stringify({ user: "user_ada", id: "dev_x" })]) {
      sessionStorage.setItem(DEVICE_KEY, junk);
      expect(deviceId("user_ada"), junk).toMatch(/^web_[0-9a-f]{24}$/);
    }
  });
});
