import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { cloudProjects, parseEnvFile } from "./cloudProjects";

describe("parseEnvFile", () => {
  it("reads plain, exported, quoted and multi-line values", () => {
    expect(parseEnvFile([
      "# a comment", "PLAIN=one two # note", "export SHELL_STYLE=three", "EMPTY=", "NOTE= # to fill in", "SINGLE='a # b'",
      'DOUBLE="line\\nnext \\"quoted\\""', 'PEM="-----BEGIN-----\nabc\n-----END-----"', "URL=https://a.example/?x=1#top", "not a line",
    ].join("\r\n").replace("PEM=\"-----BEGIN-----\r\nabc\r\n", "PEM=\"-----BEGIN-----\nabc\n"))).toEqual({
      PLAIN: "one two", SHELL_STYLE: "three", SINGLE: "a # b", DOUBLE: 'line\nnext "quoted"',
      PEM: "-----BEGIN-----\nabc\n-----END-----", URL: "https://a.example/?x=1#top",
    });
  });

  it("does not take the next line for the value of an empty name", () => {
    expect(parseEnvFile("FIRST=\nSECOND=two")).toEqual({ SECOND: "two" });
  });
});

describe("what a refusal says", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const answers = (status: number, body: unknown) => vi.spyOn(bridgeApi, "callCloudProjects").mockResolvedValue({ status, body });

  it("explains the refusals it knows, and never shows a raw code", async () => {
    answers(400, { error: "sign_in_refused", detail: "region" });
    await expect(cloudProjects.signInAgent("claude", "bedrock", {})).rejects.toThrow("Region does not look right");
    answers(400, { error: "sign_in_refused", detail: "way" });
    await expect(cloudProjects.signInAgent("claude", "plan", {})).rejects.toThrow("That sign-in does not look right");
    answers(400, { error: "invalid", detail: "too_large" });
    await expect(cloudProjects.home()).rejects.toThrow("too large to store");
    answers(400, { error: "bad_setup", detail: "install must be text" });
    await expect(cloudProjects.home()).rejects.toThrow("The setup was not saved: install must be text.");
    answers(502, null);
    await expect(cloudProjects.home()).rejects.toThrow("did not answer as expected");
  });
});
