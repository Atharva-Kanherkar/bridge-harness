import { describe, expect, it } from "vitest";
import { accountName, connectionChanges, connectionExtras, connectionPhrase, projectName } from "./personalAppShared";

const own = { harness: "codex", server: "claude.ai Slack" };
const work = { harness: "codex", account: "work", cwd: "/tmp/qa-work", server: "claude.ai Slack" };

describe("a personal app's connection, as the person reads it", () => {
  it("default labels are your own login and user-wide", () => {
    expect([accountName(undefined), accountName(null), accountName("work")]).toEqual(["your own login", "your own login", "work"]);
    expect([projectName(undefined), projectName(null), projectName("/repo")]).toEqual(["user-wide", "user-wide", "/repo"]);
    expect(connectionPhrase(own)).toBe("claude.ai Slack via Codex, your own login, user-wide");
    expect(connectionPhrase(work)).toBe("claude.ai Slack via Codex, work account, project /tmp/qa-work");
  });

  it("headers add only what is not the default, with the project's folder name", () => {
    expect(connectionExtras(own)).toEqual([]);
    expect(connectionExtras(work)).toEqual(["work account", "project qa-work"]);
  });

  it("an account-only and a project-only change read differently when agent and server match", () => {
    expect(connectionChanges(own, { ...own, account: "work" })).toEqual(["Account changes from your own login to work."]);
    expect(connectionChanges(own, { ...own, cwd: "/tmp/qa-work" })).toEqual(["Project changes from user-wide to /tmp/qa-work."]);
    expect(connectionChanges({ ...own, account: "personal", cwd: "/tmp/qa-personal" }, work)).toEqual([
      "Account changes from personal to work.",
      "Project changes from /tmp/qa-personal to /tmp/qa-work.",
    ]);
    expect(connectionChanges(own, { harness: "claude", server: "claude.ai Slack Work" })).toEqual([
      "Agent changes from Codex to Claude Code.",
      "Server changes from claude.ai Slack to claude.ai Slack Work.",
    ]);
    expect(connectionChanges(own, { ...own, account: null, cwd: null }), "absent and null are the same default").toEqual([]);
  });

  it("identity text carries only the ids and the path it was given", () => {
    const text = [connectionPhrase(work), ...connectionExtras(work), ...connectionChanges(own, work)].join(" ");
    for (const word of text.match(/[\w./-]+/g) ?? []) {
      expect(["claude.ai", "Slack", "via", "Codex", "work", "account", "project", "/tmp/qa-work", "qa-work", "Account", "changes", "from", "your", "own", "login", "to", "work.", "Project", "user-wide", "/tmp/qa-work."]).toContain(word);
    }
  });
});
