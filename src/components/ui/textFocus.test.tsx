// @vitest-environment jsdom
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { Input } from "./input";
import { InputGroup, InputGroupInput } from "./input-group";
import { LookProvider, type Look } from "./look";
import { Radio, RadioGroup } from "./radio-group";
import { RowButton } from "./row";
import { SelectButton } from "./select";
import { Switch } from "./switch";
import { Textarea } from "./textarea";

const SRC = join(__dirname, "../..");
const LOOKS: Look[] = ["app", "chat"];
/** A class that changes how a frame is drawn because something in it has focus. */
const FRAME_FOCUS = /(?:focus-within|has-focus-visible|has-\[[^\]\s]*:focus[^\s"'`]*\])[^\s"'`]*:(?:border|ring|shadow|outline)[^\s"'`]*/g;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });
const draw = (look: Look, node: ReactNode) => { act(() => root.render(<LookProvider look={look}>{node}</LookProvider>)); };
const slot = (name: string) => host.querySelector<HTMLElement>(`[data-slot="${name}"]`)!.className;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("focus on a text field", () => {
  it.each(LOOKS)("draws nothing on the field primitives in the %s look", look => {
    draw(look, <><Input aria-label="Name" /><Textarea aria-label="Body" /><InputGroup><InputGroupInput aria-label="Find" /></InputGroup></>);
    for (const name of ["input-control", "textarea-control", "input-group"]) {
      expect(slot(name), name).toContain("border");
      expect(slot(name), name).not.toMatch(/focus/);
    }
  });

  it.each(LOOKS)("leaves the invalid border in the %s look", look => {
    draw(look, <><Input aria-label="Name" aria-invalid /><Textarea aria-label="Body" aria-invalid /><InputGroup><InputGroupInput aria-label="Find" aria-invalid /></InputGroup></>);
    expect(slot("input-control")).toMatch(/has-aria-invalid:border-destructive/);
    expect(slot("textarea-control")).toMatch(/has-aria-invalid:border-destructive/);
    expect(slot("input-group")).toMatch(/has-\[input\[aria-invalid\],textarea\[aria-invalid\]\]:border-destructive/);
  });

  it("is never drawn by a frame around the field, on any screen", () => {
    const offenders = sources(SRC).flatMap(path => (readFileSync(path, "utf8").match(FRAME_FOCUS) ?? []).map(found => `${relative(SRC, path)}: ${found}`));
    expect(offenders, "a text field shows focus with its caret: see docs/design/ui-rules.md").toEqual([]);
  });

  it("is left out of the global outline, which every other control keeps", () => {
    const css = readFileSync(join(SRC, "index.css"), "utf8");
    expect(css).toMatch(/\n {2}:focus-visible \{\s*outline: 2px solid var\(--color-ring\);/);
    expect(css).toMatch(/\n {2}:read-write:focus-visible \{\s*outline: none;/);
  });
});

describe("keyboard focus on a control", () => {
  it.each(LOOKS)("keeps its ring in the %s look", look => {
    draw(look, <>
      <Button>Save</Button>
      <Checkbox aria-label="Done" />
      <Switch aria-label="Sync" checked={false} onCheckedChange={() => {}} />
      <RadioGroup><Radio value="a" aria-label="A" /></RadioGroup>
      <SelectButton>Newest</SelectButton>
      <RowButton>Open</RowButton>
    </>);
    const controls = [...host.querySelectorAll<HTMLElement>("button, [role='checkbox'], [role='switch'], [role='radio']")];
    expect(controls.length).toBeGreaterThanOrEqual(6);
    for (const control of controls) expect(control.className, control.outerHTML.slice(0, 80)).toMatch(/focus-visible:ring-(?:2|\[3px\])/);
  });
});
