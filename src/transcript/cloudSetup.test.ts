import { describe, expect, it } from "vitest";
import { SETUP_ORDER, type SetupProgress, type SetupStep } from "../../shared/cloud-projects/setup-progress";
import { cloudSetupRun, foldCloudSetup } from "./cloudSetup";
import { groupItems } from "./grouping";
import { itemSignature, type ConversationItem } from "./item";
import { drawnItems } from "./toolCallsInChat";

let count = 0;
const row = (more: Partial<ConversationItem>): ConversationItem => {
  count += 1;
  return { key: `row-${count}`, itemId: `item-${count}`, type: "activity", eventId: count, sequence: count, turn: 1, text: "", status: "completed", data: {}, ...more };
};
const person = (text: string) => row({ type: "message", role: "user", text });
const agent = (text: string) => row({ type: "message", role: "assistant", text });
const ran = (command: string) => row({ title: command, data: { type: "commandExecution", command } });
const at = (now: SetupStep, more: Partial<SetupProgress> = {}) => row({
  title: now,
  data: { cloudSetup: { repo: "acme/api", began: 1, state: "working", at: count, now, steps: Object.fromEntries(SETUP_ORDER.slice(0, SETUP_ORDER.indexOf(now) + 1).map(step => [step, { ms: 1_000, words: step }])), needs: [], signIn: null, ...more } satisfies SetupProgress },
});
/** Each row in a word: what was said, or the steps of the card with what ran in them. */
const shape = (items: ConversationItem[]) => foldCloudSetup(items).map(item => {
  const run = cloudSetupRun(item);
  if (!run) return item.text || item.title;
  return { [run.progress.state]: Object.fromEntries(Object.entries(run.calls).map(([step, calls]) => [step, calls.map(call => call.title)])) };
});

describe("foldCloudSetup", () => {
  it("leaves a chat without a setup as it is", () => {
    const items = [person("Fix the cart"), ran("npm test"), agent("Fixed")];
    expect(foldCloudSetup(items)).toBe(items);
  });

  it("puts what the agent ran under the step that was running, and its last words after the card", () => {
    expect(shape([
      person("Set up"), at("computer"), at("read"), ran("cat README.md"), agent("It needs Node."), ran("bridge step install 'Packages'"), ran("npm ci"),
      at("install"), ran("npm run build"), at("test"), ran("npm run dev"), agent("The shop opens."), at("clean"), ran("bridge build"), at("clean", { state: "ready" }),
      person("Fix the cart"), ran("npm test"),
    ])).toEqual([
      "Set up",
      { ready: { read: ["cat README.md"], install: ["bridge step install 'Packages'", "npm ci", "npm run build"], test: ["npm run dev"], clean: ["bridge build"] } },
      "The shop opens.",
      "Fix the cart",
      "npm test",
    ]);
  });

  it("keeps the agent's words in the card while it works or waits for a key", () => {
    const items = [person("Set up"), at("read"), agent("I asked for a key.")];
    expect(shape(items)).toEqual(["Set up", { working: {} }]);
    const needs = [{ kind: "key", name: "MAIL_KEY", optional: false, state: "open" } as const];
    expect(shape([...items, at("read", { state: "waiting", needs })])).toEqual(["Set up", { waiting: {} }]);
  });

  it("stays one card when the person writes meanwhile, with the words around that message", () => {
    const asked = [person("Set up"), at("install"), ran("ls"), agent("Node 22 or 24?"), at("install", { state: "waiting" })];
    expect(shape(asked)).toEqual(["Set up", { waiting: { install: ["ls"] } }, "Node 22 or 24?"]);
    expect(shape([...asked, person("24"), at("install"), agent("Taking 24."), ran("npm ci"), agent("Installing.")]))
      .toEqual(["Set up", { working: { install: ["ls", "npm ci"] } }, "Node 22 or 24?", "24", "Taking 24."]);
  });

  it("leaves other work alone when a setup ended without being saved, and goes on with it when it is taken up again", () => {
    const unsaved = [person("Set up"), at("install"), agent("I could not install it."), at("install", { state: "waiting" }), person("Fix the cart"), ran("npm test"), agent("Fixed.")];
    expect(shape(unsaved)).toEqual(["Set up", { waiting: {} }, "I could not install it.", "Fix the cart", "npm test", "Fixed."]);
    expect(cloudSetupRun(foldCloudSetup(unsaved)[1])?.left).toBe(true);
    const [, card, ...rest] = foldCloudSetup([...unsaved, at("install"), ran("npm ci")]);
    expect(cloudSetupRun(card)).toMatchObject({ left: false, progress: { state: "working" } });
    expect(rest.map(item => item.text)).toEqual(["I could not install it.", "Fix the cart", "Fixed."]);
    expect(shape([...unsaved, person("Set it up"), at("read", { began: 2 })]).slice(-2)).toEqual(["Set it up", { working: {} }]);
  });

  it("shows the agent's last words and what Bridge adds when the clean run fails", () => {
    expect(shape([person("Set up"), at("install"), agent("It needs Node."), agent("The shop opens."), at("clean"), ran("bridge build"), at("clean", { state: "failed" }), agent("The install script did not work.")]))
      .toEqual(["Set up", { failed: { clean: ["bridge build"] } }, "The shop opens.", "The install script did not work."]);
  });

  it("lists what the agent delegated, and keeps an artifact as a row", () => {
    expect(shape([person("Set up"), at("read"), row({ type: "delegation", title: "Read the docs" }), row({ type: "artifact", title: "Report" })])).toEqual(["Set up", { working: { read: ["Read the docs"] } }, "Report"]);
  });

  it.each([{}, { state: "waiting" }, { ...at("read").data.cloudSetup as SetupProgress, needs: {} }, { ...at("read").data.cloudSetup as SetupProgress, now: "later" }, { ...at("read").data.cloudSetup as SetupProgress, steps: { read: 1 } }, "ready"])("takes a record it cannot draw for an ordinary row: %j", cloudSetup => {
    const items = [person("Hello"), row({ title: "Tool", data: { cloudSetup } }), row({ title: "Claimed", data: { cloudSetupRun: {} } })];
    expect(shape(items)).toEqual(["Hello", "Tool", "Claimed"]);
  });

  it("starts at the last message when a chat turns out to be a setup, and again for the next one", () => {
    expect(shape([
      person("Hello"), ran("ls"), agent("Hi"), person("Set it up again"), ran("cat README.md"), at("install"), row({ type: "error", text: "It ran out of time." }), at("install", { state: "stopped" }),
      person("Once more"), at("read"),
    ])).toEqual([
      "Hello", "ls", "Hi", "Set it up again", { stopped: { read: ["cat README.md"] } }, "It ran out of time.", "Once more", { working: {} },
    ]);
  });

  it("is a row of its own that no setting hides, and that changes when something in it does", () => {
    const items = [person("Set up"), at("read"), ran("ls"), agent("Done"), at("clean", { state: "ready" })];
    const folded = foldCloudSetup(items);
    expect(groupItems(folded).map(({ kind }) => kind)).toEqual(["item", "item", "item"]);
    for (const mode of ["zen", "hideAll", "hideSuccessful"] as const) expect(drawnItems(folded, mode, { liveTurn: null })).toContain(folded[1]);
    const before = foldCloudSetup(items.slice(0, 2))[1];
    const [, card] = foldCloudSetup(items.slice(0, 3));
    expect(card.key).toBe(before.key);
    expect(itemSignature(card)).not.toBe(itemSignature(before));
  });
});
