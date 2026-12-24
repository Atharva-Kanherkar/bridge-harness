// @vitest-environment jsdom
// A sign-in raised by a failed turn must say how it ended, not just vanish.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { AcpRegistrySnapshot } from "../protocol/generated/protocol";
import type { Health, TerminalChunk, TerminalExit } from "../types";
import { ProviderSignInDialog } from "./ProviderSignInDialog";

let container: HTMLDivElement;
let root: Root;
let emitChunk: (chunk: TerminalChunk) => void;
let emitExit: (exit: TerminalExit) => void;
const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const buttonByText = (needle: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === needle);
const healthWith = (authState: "signed_in" | "signed_out" | "unknown") =>
  ({ adapters: [{ id: "claude", authState }] }) as unknown as Health;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(bridgeApi, "onTerminal").mockImplementation(async handler => { emitChunk = handler; return () => undefined; });
  vi.spyOn(bridgeApi, "onTerminalExited").mockImplementation(async handler => { emitExit = handler; return () => undefined; });
  vi.spyOn(bridgeApi, "startProviderLogin").mockResolvedValue({ workspaceId: "provider-login", terminalId: "claude" });
  vi.spyOn(bridgeApi, "cancelProviderLogin").mockResolvedValue();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function open(props: { onRetry?: () => void; onClose?: () => void; onAuthChanged?: () => void; account?: string; label?: string } = {}) {
  act(() => {
    root.render(<ProviderSignInDialog provider="claude" account={props.account} label={props.label ?? "Claude Code"} onAuthChanged={props.onAuthChanged ?? (() => undefined)} onClose={props.onClose ?? (() => undefined)} onRetry={props.onRetry} />);
  });
  await flush();
}

async function finish(output = "Login successful.", terminalId = "claude") {
  act(() => emitChunk({ sessionId: "provider-login", terminalId, data: output } as TerminalChunk));
  act(() => emitExit({ sessionId: "provider-login", terminalId }));
  await flush();
}

describe("provider sign-in dialog", () => {
  it("shows one header and the sign-in link while the flow runs", async () => {
    await open();
    act(() => emitChunk({ sessionId: "provider-login", terminalId: "claude", data: "Visit https://claude.ai/oauth/authorize?code=1 to sign in" } as TerminalChunk));
    expect(document.body.textContent).toContain("Sign in to Claude Code");
    expect(document.body.textContent).not.toContain("Connect Claude Code");
    expect(document.querySelector('a[href^="https://claude.ai/oauth"]')?.textContent).toContain("Open sign-in page");
    expect(document.querySelector('input[aria-label="Reply to the Claude Code sign-in prompt"]')).not.toBeNull();
  });

  it("confirms the sign-in and offers the retry once the provider reports signed in", async () => {
    vi.spyOn(bridgeApi, "health").mockResolvedValue(healthWith("signed_in"));
    const onRetry = vi.fn();
    const onClose = vi.fn();
    const onAuthChanged = vi.fn();
    await open({ onRetry, onClose, onAuthChanged });
    await finish();
    expect(document.body.textContent).toContain("Signed in to Claude Code");
    expect(onAuthChanged).toHaveBeenCalled();
    act(() => buttonByText("Retry message")!.click());
    expect(onClose).toHaveBeenCalled();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("says Done instead of offering a retry when there is nothing to resend", async () => {
    vi.spyOn(bridgeApi, "health").mockResolvedValue(healthWith("unknown"));
    await open();
    await finish();
    expect(document.body.textContent).toContain("Signed in to Claude Code");
    expect(buttonByText("Retry message")).toBeUndefined();
    expect(buttonByText("Done")).toBeDefined();
  });

  it("confirms browser sign-in before the vendor terminal exits and retries once", async () => {
    vi.spyOn(bridgeApi, "health").mockResolvedValue(healthWith("signed_in"));
    const onRetry = vi.fn();
    const onClose = vi.fn();
    await open({ onRetry, onClose });
    act(() => emitChunk({ sessionId: "provider-login", terminalId: "claude", data: "Visit https://claude.ai/oauth/authorize" } as TerminalChunk));
    expect(buttonByText("Check sign-in")).toBeDefined();
    act(() => buttonByText("Check sign-in")!.click());
    await flush();
    expect(document.body.textContent).toContain("Signed in to Claude Code");
    expect(bridgeApi.cancelProviderLogin).toHaveBeenCalledWith("claude");
    act(() => buttonByText("Retry message")!.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(["unknown", "missing", "unavailable"] as const)("does not trust %s health when the vendor has not exited", async state => {
    vi.spyOn(bridgeApi, "health").mockImplementation(async () => {
      if (state === "unavailable") throw new Error("unavailable");
      return state === "missing" ? { adapters: [] } as unknown as Health : healthWith(state);
    });
    await open({ onRetry: vi.fn() });
    act(() => buttonByText("Check sign-in")!.click());
    await flush();
    expect(document.body.textContent).toContain("Couldn't confirm sign-in");
    expect(buttonByText("Retry message")).toBeUndefined();
    act(() => buttonByText("Check again")!.click());
    await flush();
    expect(document.body.textContent).toContain("Couldn't confirm sign-in");
  });

  it("does not offer a message retry when a manual check still reports signed out", async () => {
    vi.spyOn(bridgeApi, "health").mockResolvedValue(healthWith("signed_out"));
    await open({ onRetry: vi.fn() });
    act(() => buttonByText("Check sign-in")!.click());
    await flush();
    expect(document.body.textContent).toContain("Sign-in didn't finish");
    expect(buttonByText("Retry message")).toBeUndefined();
    act(() => buttonByText("Try again")!.click());
    await flush();
    expect(bridgeApi.startProviderLogin).toHaveBeenCalledTimes(2);
  });

  it("reports a failed sign-in when the provider is still signed out", async () => {
    vi.spyOn(bridgeApi, "health").mockResolvedValue(healthWith("signed_out"));
    await open({ onRetry: vi.fn() });
    await finish();
    expect(document.body.textContent).toContain("Sign-in didn't finish");
    expect(buttonByText("Retry message")).toBeUndefined();
    act(() => buttonByText("Try again")!.click());
    await flush();
    expect(document.body.textContent).toContain("Sign in to Claude Code");
    expect(bridgeApi.startProviderLogin).toHaveBeenCalledTimes(2);
  });

  it("trusts the vendor's own failure text over a stale signed-in probe", async () => {
    const health = vi.spyOn(bridgeApi, "health").mockResolvedValue(healthWith("signed_in"));
    await open();
    await finish("OAuth error: authorization denied");
    expect(document.body.textContent).toContain("Sign-in didn't finish");
    expect(health).not.toHaveBeenCalled();
  });

  it("drops a check that finishes after the dialog closed", async () => {
    let answer!: (health: Health) => void;
    vi.spyOn(bridgeApi, "health").mockReturnValue(new Promise(resolve => { answer = resolve; }));
    await open();
    await finish();
    expect(document.body.textContent).toContain("Checking your Claude Code sign-in");
    act(() => buttonByText("Cancel")!.click());
    answer(healthWith("signed_out"));
    await flush();
    expect(document.body.textContent).not.toContain("Sign-in didn't finish");
    expect(document.body.textContent).toContain("Sign in to Claude Code");
  });

  it("does not claim success when the sign-in status cannot be read", async () => {
    const health = vi.spyOn(bridgeApi, "health").mockRejectedValue(new Error("daemon unavailable"));
    await open({ onRetry: vi.fn() });
    await finish();
    expect(document.body.textContent).toContain("Couldn't confirm sign-in");
    expect(document.body.textContent).not.toContain("Signed in to Claude Code");
    expect(buttonByText("Retry message")).toBeUndefined();
    health.mockResolvedValue(healthWith("signed_in"));
    act(() => buttonByText("Check again")!.click());
    await flush();
    expect(document.body.textContent).toContain("Signed in to Claude Code");
  });

  it("does not claim success when health never mentions the provider", async () => {
    vi.spyOn(bridgeApi, "health").mockResolvedValue({ adapters: [] } as unknown as Health);
    await open();
    await finish();
    expect(document.body.textContent).toContain("Couldn't confirm sign-in");
  });

  describe("on an extra account", () => {
    const personal = { account: "personal", label: "Claude · Personal" };

    it("signs that account in, not the own login", async () => {
      // The loop: a chat on Personal expired, the dialog signed the own login
      // in, Personal stayed expired, and the retry reopened the dialog.
      await open(personal);
      expect(bridgeApi.startProviderLogin).toHaveBeenCalledWith("claude", "personal");
      expect(document.body.textContent).toContain("Sign in to Claude · Personal");
      expect(buttonByText("Check sign-in")).toBeUndefined();
    });

    it("confirms on the account's own exit without reading the own login's health", async () => {
      const health = vi.spyOn(bridgeApi, "health").mockResolvedValue(healthWith("signed_out"));
      const onRetry = vi.fn();
      await open({ ...personal, onRetry });
      // Output on the own login's terminal belongs to another sign-in.
      await finish("Login successful.", "claude");
      expect(document.body.textContent).toContain("Sign in to Claude · Personal");
      await finish("Login successful.", "claude:account:personal");
      expect(document.body.textContent).toContain("Signed in to Claude · Personal");
      expect(health).not.toHaveBeenCalled();
      act(() => buttonByText("Retry message")!.click());
      expect(onRetry).toHaveBeenCalledTimes(1);
    });

    it("reports the account's failure and retries the same account", async () => {
      await open(personal);
      await finish("OAuth error: authorization denied", "claude:account:personal");
      expect(document.body.textContent).toContain("Sign-in didn't finish");
      act(() => buttonByText("Try again")!.click());
      await flush();
      expect(bridgeApi.startProviderLogin).toHaveBeenNthCalledWith(2, "claude", "personal");
    });

    it("cancels the account's vendor process", async () => {
      await open({ ...personal, onClose: () => {
        root.render(<ProviderSignInDialog provider={null} label="" onAuthChanged={() => undefined} onClose={() => undefined} />);
      } });
      act(() => buttonByText("Cancel")!.click());
      await flush();
      expect(bridgeApi.cancelProviderLogin).toHaveBeenCalledWith("claude", "personal");
    });
  });

  describe("for an agent from the ACP Registry", () => {
    const google = { id: "oauth-personal", name: "Continue with Google", kind: "agent" as const, terminal: false };
    const registry = (installed: object, operation: object | null = null) =>
      ({ agents: [{ id: "antigravity-acp", name: "Google Antigravity", installed: { signInMethods: [google], ...installed }, operation }] }) as unknown as AcpRegistrySnapshot;
    const openAgent = async (onRetry?: () => void) => {
      act(() => {
        root.render(<ProviderSignInDialog provider="antigravity-acp" label="Antigravity" onAuthChanged={() => undefined} onClose={() => undefined} onRetry={onRetry} />);
      });
      await flush();
    };

    it("runs the agent's own sign-in and offers the retry once a session proves it", async () => {
      const read = vi.spyOn(bridgeApi, "acpRegistry").mockResolvedValue(registry({ signedIn: false }));
      const start = vi.spyOn(bridgeApi, "authenticateAcpAgent").mockImplementation(async () => {
        const running = registry({ signedIn: false }, { kind: "sign_in", running: true });
        read.mockResolvedValue(running);
        return running;
      });
      let changed: () => void = () => undefined;
      vi.spyOn(bridgeApi, "onAdaptersChanged").mockImplementation(async handler => { changed = handler; return () => undefined; });
      await openAgent(vi.fn());
      expect(bridgeApi.startProviderLogin).not.toHaveBeenCalled();
      act(() => buttonByText("Continue with Google")!.click());
      await flush();
      await flush();
      expect(start).toHaveBeenCalledWith("antigravity-acp", "oauth-personal");
      expect(document.body.textContent).toContain("Finish signing in in your browser");
      read.mockResolvedValue(registry({ signedIn: true }));
      act(() => changed());
      await flush();
      await flush();
      expect(document.body.textContent).toContain("Signed in to Antigravity");
      expect(buttonByText("Retry message")).toBeDefined();
    });

    it("shows why the agent's sign-in failed and lets the person try again", async () => {
      vi.spyOn(bridgeApi, "acpRegistry").mockResolvedValue(registry({ signedIn: false }, { kind: "sign_in", running: false, error: "The browser window was closed" }));
      vi.spyOn(bridgeApi, "authenticateAcpAgent").mockResolvedValue(registry({ signedIn: false }, { kind: "sign_in", running: true }));
      vi.spyOn(bridgeApi, "onAdaptersChanged").mockResolvedValue(() => undefined);
      await openAgent();
      expect(document.querySelector('[role="alert"]')).toBeNull();
      act(() => buttonByText("Continue with Google")!.click());
      await flush();
      await flush();
      expect(document.querySelector('[role="alert"]')?.textContent).toContain("The browser window was closed");
      expect(buttonByText("Continue with Google")!.disabled).toBe(false);
    });
  });

  it("cancels the vendor process when the user cancels", async () => {
    const onClose = vi.fn(() => {
      root.render(<ProviderSignInDialog provider={null} label="" onAuthChanged={() => undefined} onClose={() => undefined} />);
    });
    await open({ onClose });
    act(() => buttonByText("Cancel")!.click());
    await flush();
    expect(onClose).toHaveBeenCalled();
    expect(bridgeApi.cancelProviderLogin).toHaveBeenCalledWith("claude");
  });
});
