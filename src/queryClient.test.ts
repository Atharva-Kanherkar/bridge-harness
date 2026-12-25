import { describe, expect, it } from "vitest";
import { createBridgeQueryClient } from "./queryClient";

describe("Bridge query client", () => {
  it("does not retry local Tauri calls or refetch on generic window focus", () => {
    const options = createBridgeQueryClient().getDefaultOptions().queries;

    expect(options?.retry).toBe(false);
    expect(options?.refetchOnWindowFocus).toBe(false);
    expect(options?.staleTime).toBe(30_000);
  });
});
