import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BRIDGE_METHODS } from "./protocol/generated/protocol";

describe("the api boundary consumes the generated contract", () => {
  const source = readFileSync(fileURLToPath(new URL("./api.ts", import.meta.url)), "utf8");

  it("routes every command through the typed call() helper", () => {
    expect(source.match(/\binvoke\(/g)).toHaveLength(1);
    expect(source).not.toMatch(/\binvoke\("/);
  });

  it("routes every event subscription through the typed subscribe() helper", () => {
    const targets = [...source.matchAll(/\blisten(?:<[^>]*>)?\(([^,]+),/g)].map(match => match[1].trim());
    expect(targets).toEqual(["notification", "name", '"bridge-menu-bar-connection"', '"bridge-menu-bar-settings"', '"bridge-meter-tray"', '"bridge-open-artifact"', "MENU_COMMAND_EVENT", "LAUNCH_EVENT", "AGENT_EVENT_BATCH"]);
  });

  it("relays only the shell's presentation hints through shellListen()", () => {
    const relayed = [...source.matchAll(/\bshellListen(?:<[^>]*>)?\(([^,]+),/g)].map(match => match[1].trim()).filter(target => target !== "name: string");
    expect(relayed).toEqual(['"bridge-provider-usage-overviews"', '"bridge-menu-bar-settings-changed"', '"bridge-usage-overview"', '"bridge-everywhere-settings-changed"']);
  });

  it("only calls methods the generated registry declares", () => {
    const registered = new Set<string>(BRIDGE_METHODS.map(entry => entry.method));
    const called = [...source.matchAll(/\bcall\("([^"]+)"/g)].map(match => match[1]);
    expect(called.length).toBeGreaterThan(70);
    for (const method of called) {
      expect(registered, `${method} is not in the generated method registry`).toContain(method);
    }
  });
});
