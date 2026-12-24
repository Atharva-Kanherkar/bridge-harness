// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import * as pageExport from "../../pageExport";
import { applyTheme } from "../../theme";
import { themeEditor } from "../../themes/editor";
import * as ownPicture from "../../themes/ownPicture";
import { colorsOnPage } from "../../themes/measure";
import { paintedFor } from "../../themes/active";
import { themes } from "../../themes/store";
import { ThemeEditorHost } from "./ThemeEditorHost";
import { ThemesPage } from "./ThemesPage";

// Making a theme the way a person does, from Settings, on the mock core.
let container: HTMLDivElement;
let root: Root;
let stop: () => void;
const settle = (ms = 20) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const panel = () => document.querySelector<HTMLElement>('[role="dialog"][data-theme-editor]');
const named = <T extends HTMLElement = HTMLButtonElement>(name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<T>("button, input, [role=slider], [role=menuitem]")].find(element => (element.getAttribute("aria-label") ?? element.textContent) === name)!;
const click = async (name: string, within?: ParentNode) => { expect(named(name, within), name).toBeTruthy(); await act(async () => named(name, within).click()); await settle(); };
const nameField = () => panel()!.querySelector<HTMLInputElement>('input[placeholder="Rosewood"]')!;
const type = async (field: HTMLInputElement, text: string) => {
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const press = (target: Element, key: string, init: KeyboardEventInit = {}) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });
const pointer = (target: Element, kind: string, x: number, y: number, init: PointerEventInit = {}) => act(async () => { target.dispatchEvent(new PointerEvent(kind, { bubbles: true, cancelable: true, pointerId: 1, button: 0, clientX: x, clientY: y, ...init })); });
const openFile = async (text: string, size?: number, picture?: File) => {
  const input = named<HTMLInputElement>("Choose a theme file");
  const file = new File([text], "theme.json");
  Object.defineProperty(file, "text", { value: async () => text });
  if (size) Object.defineProperty(file, "size", { value: size });
  Object.defineProperty(input, "files", { value: picture ? [picture, file] : [file], configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
};
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(element => element.textContent);

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal("PointerEvent", class extends MouseEvent { pointerId: number; constructor(kind: string, init: PointerEventInit = {}) { super(kind, init); this.pointerId = init.pointerId ?? 1; } });
  HTMLElement.prototype.setPointerCapture = () => {};
  await themes.refresh();
  for (const { id } of themes.state().library!.themes) await themes.remove(id);
  await themes.useDefault();
  applyTheme("light");
  container = document.createElement("div");
  document.body.append(container);
  stop = themes.start();
  await act(async () => { root = createRoot(container); root.render(<><ThemesPage /><ThemeEditorHost /></>); });
  await settle(60);
  await click("Yours");
});

afterEach(async () => {
  await act(async () => { themeEditor.discard(); });
  await act(async () => root.unmount());
  stop();
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The panel's code is loaded when it is first needed. */
const opened = async () => { for (let tries = 0; tries < 100 && !panel(); tries += 1) await settle(30); };
const make = async (name = "Rosewood") => {
  await click("New theme");
  await opened();
  await type(nameField(), name);
};

describe("making a theme", () => {
  it("goes from two colors to a saved theme that is on", async () => {
    await make();
    expect(panel()!.textContent).toContain("Bridge works out the other colors from these two.");
    expect([...panel()!.querySelectorAll("input.font-mono")].map(input => input.getAttribute("aria-label"))).toEqual(["Background color", "Accent color"]);
    await type(named("Background color", panel()!) as unknown as HTMLInputElement, "#fbeff0");
    expect(colorsOnPage()!["--light-background"]).toBe("#fbeff0");
    await click("Save theme", panel()!);
    expect(panel()).toBeNull();
    expect(named("On now: Rosewood")).toBeTruthy();
  });

  it("shows every color, finds one by name and explains text that is not a color", async () => {
    await make();
    await click("Change every color on its own", panel()!);
    expect(panel()!.querySelectorAll("input.font-mono")).toHaveLength(15);
    const find = named("Find a color", panel()!) as unknown as HTMLInputElement;
    await type(find, "sidebar");
    expect([...panel()!.querySelectorAll("input.font-mono")].map(input => input.getAttribute("aria-label"))).toEqual(["Sidebar color", "Selected row color"]);
    await type(find, "zzz");
    expect(panel()!.textContent).toContain("No color has that name.");
    // The first Escape clears the search, not the theme.
    await press(find, "Escape");
    expect(find.value).toBe("");
    expect(themeEditor.state()!.leaving).toBe(false);

    const text = named("Text color", panel()!) as unknown as HTMLInputElement;
    await type(text, "nope");
    expect(alerts()).toEqual([]);
    await act(async () => text.blur());
    expect(alerts()).toEqual(["This is not a color. Use one like #8a4fff."]);
    expect([text.value, text.getAttribute("aria-invalid"), document.getElementById(text.getAttribute("aria-describedby")!)!.textContent]).toEqual(["nope", "true", alerts()[0]]);
    await click("Save theme", panel()!);
    expect(alerts()).toContain("One color is not a color yet. Fix the marked one first.");
    await type(text, "#223344");
    await act(async () => text.blur());
    expect(alerts()).toEqual([]);
    expect(text.value).toBe("#223344");
  });

  it("lists what was adjusted to stay readable", async () => {
    await make();
    await type(named("Background color", panel()!) as unknown as HTMLInputElement, "#7f7f7f");
    const toggle = [...panel()!.querySelectorAll("button")].find(button => button.textContent?.endsWith("adjusted to stay readable"))!;
    await act(async () => toggle.click());
    const rows = [...panel()!.querySelectorAll('[aria-label="Adjusted colors"] li')];
    expect(toggle.textContent).toBe(`${rows.length} colors adjusted to stay readable`);
    expect(rows[0].textContent).toMatch(/from #[0-9a-f]{6} to #[0-9a-f]{6}/);
  });

  it("adds and removes a half, and shows the one that is being made", async () => {
    await make();
    await click("Add dark colors", panel()!);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    await click("Light", panel()!);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    await click("Remove light colors", panel()!);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(named("Add light colors", panel()!)).toBeTruthy();
  });

  it("asks before it throws work away, and Escape keeps it", async () => {
    await make();
    await press(nameField(), "Escape");
    expect(panel()!.textContent).toContain("Close without saving?");
    await press(named("Keep editing", panel()!), "Escape");
    expect(panel()!.textContent).not.toContain("Close without saving?");
    expect(nameField().value).toBe("Rosewood");
    // An Escape that belongs to an input method, or repeats while held, is not an answer.
    await press(nameField(), "Escape", { isComposing: true });
    await press(nameField(), "Escape", { repeat: true });
    expect(panel()!.textContent).not.toContain("Close without saving?");
    await click("Close the theme editor", panel()!);
    await click("Discard", panel()!);
    expect(panel()).toBeNull();
    expect(document.documentElement.dataset.palette).toBe(paintedFor(null, {})!.key);
  });

  it("moves by its header, stays in reach, and gets out of the way", async () => {
    await make();
    const box = panel()!;
    Object.defineProperty(box, "offsetWidth", { value: 352 });
    box.getBoundingClientRect = () => ({ left: 600, top: 300, width: 352, height: 400 }) as DOMRect;
    const header = box.querySelector("h2")!.parentElement!;
    await pointer(header, "pointerdown", 620, 310);
    await pointer(header, "pointermove", 120, 60);
    expect([box.style.left, box.style.top]).toEqual(["100px", "50px"]);
    await pointer(header, "pointermove", 5000, 5000);
    expect([box.style.left, box.style.top]).toEqual([`${window.innerWidth - 352 - 8}px`, `${window.innerHeight - 48}px`]);
    await pointer(header, "pointerup", 5000, 5000);
    await pointer(header, "pointermove", 120, 60);
    expect(box.style.left).toBe(`${window.innerWidth - 352 - 8}px`);
    box.getBoundingClientRect = () => ({ left: -50, top: -50 }) as DOMRect;
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect([box.style.left, box.style.top]).toEqual(["8px", "8px"]);
    await click("Shrink the theme editor", box);
    expect(box.querySelector("input")).toBeNull();
    await click("Show the theme editor", box);
    expect(nameField().value).toBe("Rosewood");
  });

  it("is not shown under Omarchy, which paints its own colors", async () => {
    await make();
    await act(async () => { document.documentElement.dataset.skin = "omarchy"; });
    await settle();
    expect(panel()).toBeNull();
    await act(async () => { delete document.documentElement.dataset.skin; });
    await settle();
    expect(panel()).not.toBeNull();
  });
});

describe("the color picker", () => {
  const openPicker = async () => { await click("Pick Accent", panel()!); await settle(60); };
  const accent = () => themeEditor.state()!.theme.colors.accent;

  it("changes the color by pointer and by keys", async () => {
    await make();
    await openPicker();
    const plane = named<HTMLElement>("Accent: strength and brightness");
    const hue = named<HTMLElement>("Accent: hue");
    plane.getBoundingClientRect = hue.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 }) as DOMRect;
    await pointer(hue, "pointerdown", 0, 0);
    await pointer(hue, "pointerup", 0, 0);
    await pointer(plane, "pointerdown", 100, 0);
    await pointer(plane, "pointerup", 100, 0);
    expect(accent()).toBe("#ff0000");
    await pointer(plane, "pointermove", 0, 0);
    expect(accent()).toBe("#ff0000");
    await press(hue, "End"); await settle(40);
    expect(hue.getAttribute("aria-valuenow")).toBe("360");
    await press(hue, "Home"); await press(hue, "ArrowRight", { shiftKey: true }); await settle(40);
    expect(accent()).toBe("#ff2a00");
    await press(hue, "ArrowLeft"); await press(plane, "ArrowDown"); await press(plane, "ArrowLeft", { shiftKey: true }); await settle(40);
    expect(plane.getAttribute("aria-valuetext")).toContain("Strength 90%, brightness 98%");
    await press(plane, "ArrowRight"); await press(plane, "ArrowUp"); await press(plane, "a"); await press(hue, "a"); await settle(40);
    expect(plane.getAttribute("aria-valuetext")).toContain("Strength 92%, brightness 100%");
  });

  it("puts the old color back on Escape and drops what was still on its way", async () => {
    await make();
    const before = accent();
    await openPicker();
    const plane = named<HTMLElement>("Accent: strength and brightness");
    plane.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 }) as DOMRect;
    await pointer(plane, "pointerdown", 50, 50);
    await settle(40);
    expect(accent()).not.toBe(before);
    await pointer(plane, "pointermove", 90, 10);
    await press(plane, "Escape");
    await settle(60);
    expect(accent()).toBe(before);
    expect(panel()).not.toBeNull();
  });
});

describe("your themes", () => {
  const more = async (action: string, name = "Rosewood") => { await click(`More for ${name}`); await click(action); };
  beforeEach(async () => { await make(); await click("Save theme", panel()!); });

  it("edits, renames and duplicates", async () => {
    await more("Edit");
    await opened();
    expect(named("Save changes", panel()!).disabled).toBe(true);
    await type(nameField(), "Rose");
    await click("Save changes", panel()!);
    expect(named("More for Rose")).toBeTruthy();
    await more("Duplicate", "Rose");
    expect(nameField().value).toBe("Rose copy");
    await click("Save theme", panel()!);
    expect(themes.state().library!.themes.map(({ id, name }) => [id, name])).toEqual([["rosewood", "Rose"], ["rose-copy", "Rose copy"]]);
  });

  it("exports the file that opens as the same theme", async () => {
    const save = vi.spyOn(pageExport, "saveExportFile").mockResolvedValue({ saved: true, path: null });
    await more("Export as a file");
    const [file, extension, text] = save.mock.calls[0];
    expect([file, extension]).toEqual(["rosewood", "json"]);
    await openFile(text);
    expect(themeEditor.state()!.theme).toEqual(themes.state().library!.themes[0]);
    expect(panel()!.textContent).toContain("You already have a theme called Rosewood.");
    expect(named("Replace it", panel()!)).toBeTruthy();
    save.mockRejectedValue(new Error("Bridge could not save the file: disk full"));
    await act(async () => { themeEditor.discard(); });
    await more("Export as a file");
    expect(alerts().join()).toContain("The disk is full.");
  });

  it("exports a theme without CSS that stays on this Mac, and says so", async () => {
    const [theme] = themes.state().library!.themes;
    await act(async () => { await themes.save({ ...theme, css: ".chat-markdown { color: red }" }, theme); });
    const list = bridgeApi.listThemes;
    let kept = ["rosewood"];
    vi.spyOn(bridgeApi, "listThemes").mockImplementation(async () => ({ ...await list(), cssKeptHere: kept }));
    const save = vi.spyOn(pageExport, "saveExportFile").mockResolvedValue({ saved: true, path: null });
    const file = async () => { await act(async () => { await themes.refresh(); }); await more("Export as a file"); return save.mock.lastCall![2]; };
    expect(await file()).not.toContain("chat-markdown");
    expect(document.body.textContent).toContain("The file of Rosewood is without its CSS, which stays on this Mac.");
    kept = [];
    expect(await file()).toContain("chat-markdown");
    expect(document.body.textContent).not.toContain("is without its CSS");
  });

  it("deletes after asking, and says when the theme is in use", async () => {
    await more("Delete");
    const ask = document.querySelector('[role="alertdialog"]')!;
    expect(ask.textContent).toContain("Delete Rosewood?");
    expect(ask.textContent).toContain("You are using this theme.");
    await click("Cancel", ask);
    expect(themes.state().library!.themes).toHaveLength(1);
    await more("Delete");
    await click("Delete", document.querySelector('[role="alertdialog"]')!);
    expect(themes.state().library!.themes).toHaveLength(0);
    expect(document.documentElement.dataset.palette).toBe(paintedFor(null, {})!.key);
  });

  it("says when a theme could not be deleted", async () => {
    vi.spyOn(bridgeApi, "removeTheme").mockRejectedValue(new Error("The disk is full."));
    await more("Delete");
    await click("Delete", document.querySelector('[role="alertdialog"]')!);
    expect(alerts()[0]).toContain("The disk is full.");
  });
});

describe("opening a file", () => {
  it("starts the CSS field anew for each theme that is opened", async () => {
    const field = () => panel()!.querySelector("textarea[aria-label='Custom CSS']");
    const file = (name: string, css?: string) => JSON.stringify({ version: 1, name, appearance: "dark", colors: { canvas: "#201018" }, css });
    await openFile(file("Rose", ".chat-markdown { color: red }"));
    expect(field()).not.toBeNull();
    await openFile(file("Plain"));
    expect(field(), "a theme without CSS starts closed").toBeNull();
    await openFile(file("Moss", ".chat-markdown { color: green }"));
    expect((field() as HTMLTextAreaElement).value).toBe(".chat-markdown { color: green }");
  });

  it("shows the theme, says why its CSS was left out, and keeps nothing yet", async () => {
    await openFile(JSON.stringify({ version: 1, name: "Rose", appearance: "dark", colors: { canvas: "#201018" }, css: "a{background:url(x)}" }));
    await opened();
    expect(panel()!.textContent).toContain("The CSS of this file was left out: CSS cannot load anything, so url() is not allowed.");
    expect(colorsOnPage()!["--dark-background"]).toBe("#201018");
    expect(themes.state().library!.themes).toHaveLength(0);
  });

  it("opens a T3 Code theme together with the picture beside it, shown as its maker made it", async () => {
    const keep = vi.spyOn(ownPicture, "keepPicture").mockResolvedValue({ id: "assets/0123456789abcdef.jpg", pixels: { data: new Uint8Array(4), width: 1, height: 1 } });
    const picture = new File(["x"], "rose.png", { type: "image/png" });
    await openFile(JSON.stringify({ version: 1, name: "Rose", appearance: "dark", colors: { canvas: "oklch(0.213423 0 0)" }, css: ".dark{}" }), undefined, picture);
    await opened();
    expect(themeEditor.state()!.theme).toMatchObject({ id: "rose", picture: { id: "assets/0123456789abcdef.jpg", dim: 0, blur: 0, solid: 0 } });
    expect(panel()!.textContent).not.toContain("open both files together");
    keep.mockClear();
    await openFile("{}", undefined, picture);
    expect(alerts()[0]).toContain("version: ");
    expect(keep).not.toHaveBeenCalled();
    keep.mockRestore();
  });

  it("names the field that is wrong, for each limit of a file", async () => {
    const good = { version: 1, id: "a", name: "A", appearance: "dark", colors: { text: "#ffffff" } };
    const tokens = Object.fromEntries(Array.from({ length: 257 }, (_, at) => [`t${at}`, {}]));
    const cases: [string, unknown][] = [
      ["version", { ...good, version: 2 }], ["id", { ...good, id: "No Spaces" }], ["id", { ...good, id: "ocean" }], ["name", { ...good, name: "x".repeat(49) }], ["appearance", { ...good, appearance: "blue" }],
      ["colors", { ...good, colors: {} }], ["colors.nope", { ...good, colors: { nope: "#ffffff" } }], ["colors.text", { ...good, colors: { text: "nope" } }],
      ["variants.dark", { ...good, variants: { dark: { text: "#ffffff" } } }], ["collection.id", { ...good, collection: { id: "", label: "L" } }],
      ["source.url", { ...good, source: { url: "http://a.b" } }], ["source.publisher", { ...good, source: { publisher: "x".repeat(101) } }], ["source.copyright", { ...good, source: { copyright: "x".repeat(1001) } }],
    ];
    for (const [field, file] of cases) {
      await openFile(JSON.stringify(file));
      expect(alerts(), field).toHaveLength(1);
      expect(alerts()[0]).toContain(`${field}: `);
      expect(named("Open a theme file").getAttribute("aria-describedby")).toBe("theme-file-problem");
    }
    for (const text of ["{", "[]", " ".repeat(256 * 1024 + 1)]) { await openFile(text); expect(alerts()[0]).toContain("file: "); }
    await openFile("{}", 2 ** 31);
    expect(alerts()[0]).toContain("a theme file is 256 KB or smaller");
    // Too many code colors are cut to what can be read, as in T3 Code, or refused. Never a crash.
    await openFile(JSON.stringify({ ...good, syntax: { dark: tokens } }));
    expect(panel() !== null || alerts().length === 1).toBe(true);
  });
});
