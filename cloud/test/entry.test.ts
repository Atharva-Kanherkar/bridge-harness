/**
 * workerd reads every named export of the Worker's entry module as an
 * entrypoint: a Durable Object class or a handler. Anything else (a string
 * constant, say) stops the runtime from starting, in `wrangler dev` and in a
 * deploy alike, while every test that calls the Worker directly still passes.
 */
import { describe, expect, it } from "vitest";
import * as entry from "../src/index";

describe("the Worker entry module", () => {
  it("exports only handlers and Durable Object classes", () => {
    for (const [name, value] of Object.entries(entry)) {
      if (name === "default") continue;
      expect(typeof value, `export ${name}`).toBe("function");
    }
  });
});
