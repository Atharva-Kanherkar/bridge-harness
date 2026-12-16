// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { askPrompt, AskInBridge } from "./AskInBridge";
import { byText, cleanup, click, inDialog, ORG, render, type } from "./test/harness";

afterEach(async () => {
  await cleanup();
  vi.unstubAllGlobals();
});

describe("Ask in Bridge", () => {
  it("copies the question for a Bridge chat with bridge-org named", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await render(<AskInBridge org={ORG} />);
    await click(byText("Ask in Bridge"));
    expect(inDialog("Copy for Bridge").disabled).toBe(true);
    await type(document.querySelector<HTMLInputElement>("#ask-in-bridge-question")!, "  Who hit Claude limits three weeks running?  ");
    await click(inDialog("Copy for Bridge"));
    expect(writeText).toHaveBeenCalledWith(
      "Using the bridge-org tools, answer this about Acme: Who hit Claude limits three weeks running?\nShow the rows you used, and say what my access could not see.",
    );
    expect(document.body.textContent).toContain("Copied. Paste it into a new chat in Bridge.");
    expect(inDialog("Copied")).toBeTruthy();
  });

  it("shows the full prompt to copy when the browser will not copy and clears the error on edit", async () => {
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: {
        writeText: () => {
          throw new Error("denied");
        },
      },
    });
    await render(<AskInBridge org={ORG} />);
    await click(byText("Ask in Bridge"));
    const input = document.querySelector<HTMLInputElement>("#ask-in-bridge-question")!;
    await type(input, "What did Growth spend on Codex?");
    await click(inDialog("Copy for Bridge"));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("would not copy");
    const fallback = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Prompt to copy"]');
    expect(fallback?.readOnly).toBe(true);
    expect(fallback?.value).toBe(askPrompt(ORG.name, "What did Growth spend on Codex?"));
    await type(input, "Updated question");
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("trims the question into the prompt", () => {
    expect(askPrompt("Acme", "  x  ")).toBe("Using the bridge-org tools, answer this about Acme: x\nShow the rows you used, and say what my access could not see.");
  });
});
