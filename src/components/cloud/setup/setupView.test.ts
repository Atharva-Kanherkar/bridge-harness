import { describe, expect, it } from "vitest";
import type { SetupProgress } from "../../../../shared/cloud-projects/setup-progress";
import type { ConversationItem } from "../../../conversation";
import { computerParts, headline, madeOf, ran, readFiles, setupRows, shownStep, spell, spent, terminal } from "./setupView";

const SECOND = 1_000;
const progress = (more: Partial<SetupProgress> = {}): SetupProgress => ({
  repo: "acme/storefront", began: 0, state: "working", at: 0, now: "install", needs: [], signIn: null,
  steps: { computer: { ms: 16 * SECOND, words: "Starting the agent" }, read: { ms: 30 * SECOND, words: "How it installs and runs" }, install: { ms: 50 * SECOND, words: "System packages" } },
  ...more,
});
const key = (state: "open" | "given" | "refused", optional = false) => ({ kind: "key" as const, name: "MAIL_API_KEY", optional, state });
const marks = (given: SetupProgress, since = 0) => setupRows(given, since).map(({ mark, note }) => [mark, note].filter(Boolean).join(" "));

let made = 0;
function call(command: string, output = "", data: Record<string, unknown> = {}): ConversationItem {
  const at = ++made;
  return { key: `call-${at}`, itemId: `call-${at}`, kind: "activity", status: "completed", title: command, text: output, eventType: "command.completed", createdAt: "2027-01-01T00:00:00Z", data: { type: "commandExecution", command, aggregatedOutput: output, exitCode: 0, ...data } } as unknown as ConversationItem;
}

describe("the rows", () => {
  it("counts on in the step that runs, and nowhere else", () => {
    expect(marks(progress(), 15 * SECOND)).toEqual(["done 16 sec", "done 30 sec", "done None", "running 1 min", "idle", "idle"]);
    expect(spent(progress(), 15 * SECOND)).toBe(111 * SECOND);
  });

  it("marks the keys while the install waits for them", () => {
    const waiting = progress({ state: "waiting", needs: [key("open"), { ...key("open"), kind: "site" }] });
    expect(marks(waiting, 60 * SECOND)).toEqual(["done 16 sec", "done 30 sec", "needed", "paused 50 sec", "idle", "idle"]);
    expect(setupRows(waiting, 0)[2].words).toBe("1 key and 1 website");
    expect([headline(waiting), shownStep(waiting), spent(waiting, 60 * SECOND)]).toEqual(["Needs you", "needs", 96 * SECOND]);
  });

  it("goes on past a key that is only nice to have", () => {
    const optional = progress({ needs: [key("open", true)] });
    expect([headline(optional), shownStep(optional), marks(optional)[2]]).toEqual([null, "install", "needed Optional"]);
  });

  it.each([[["given", "given"], "Given"], [["given", "refused"], "Partly"], [["refused", "refused"], "Skipped"]] as const)("says how %s ended", (states, note) => {
    expect(marks(progress({ needs: states.map(state => key(state)) }))[2]).toBe(`done ${note}`);
  });

  it("stops at the step it was at, and leaves a step nobody reported without a tick", () => {
    expect(marks(progress({ state: "stopped" }))).toEqual(["done 16 sec", "done 30 sec", "done None", "stopped 50 sec", "idle", "idle"]);
    const { steps } = progress();
    expect(marks(progress({ state: "ready", now: "clean", steps: { ...steps, clean: { ms: 164 * SECOND, words: "New chats start on it" } } }))).toEqual(["done 16 sec", "done 30 sec", "done None", "done 50 sec", "idle", "done 2 min"]);
  });

  it("asks nothing more of the person once it is over", () => {
    const stopped = progress({ state: "stopped", needs: [key("open")] });
    expect([headline(stopped), shownStep(stopped)]).toEqual(["Stopped", "install"]);
    expect(headline(progress({ state: "failed" }))).toBe("Not ready");
  });
});

describe("the windows", () => {
  it("shows commands without what they tell Bridge, and the end of what they printed", () => {
    const lines = terminal([call("bridge step install \"Project packages\" && npm ci", "one\ntwo\n\u001b[32madded 12 packages\u001b[0m\n"), call("bridge need-key MAIL_API_KEY --why \"a && b\"")], undefined);
    expect(lines).toEqual([
      { tone: "command", text: "npm ci" },
      { tone: "output", text: "two" },
      { tone: "good", text: "added 12 packages" },
    ]);
  });

  it("shows the script of the build that runs, and one line for the build before it", () => {
    const build = (output: string) => ({ ...call("", output), title: "bridge build" });
    expect(terminal([build("Failed"), build("Done")], "# packages\nnpm ci\n").map(({ text }) => text)).toEqual(["bash install.sh", "Failed", "npm ci", "Done"]);
  });

  it("names what the project is made of by its files", () => {
    const calls = [call("cat package.json go.mod"), call("cat compose.yaml")];
    expect(madeOf(calls)).toEqual(["Node", "Go", "Containers"]);
    expect(readFiles(calls)).toEqual(["cat package.json go.mod", "cat compose.yaml"]);
  });

  it("lists everything a step ran, with what failed", () => {
    expect(ran([call("npm ci", "", { durationMs: 38_000 }), call("npm test", "", { durationMs: 400 }), { ...call("npm run lint"), status: "failed" }]).map(({ text, note, failed }) => [text, note, failed])).toEqual([["npm ci", "38 sec", false], ["npm test", "under 1 sec", false], ["npm run lint", "", true]]);
  });

  it("knows which part of the computer comes next", () => {
    const at = (words: string) => computerParts(progress({ now: "computer", steps: { computer: { ms: 0, words } } }));
    expect([at("Starting the computer"), at("Getting your code"), at("Starting the agent"), computerParts(progress())]).toEqual([0, 1, 2, 3]);
  });

  it("spells seconds until there is a minute", () => {
    expect([spell(59_999), spell(60_000)]).toEqual([{ number: 59, unit: "sec" }, { number: 1, unit: "min" }]);
  });
});
