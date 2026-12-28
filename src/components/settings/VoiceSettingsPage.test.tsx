// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import type { VoiceLocalStatusResult } from "../../protocol/generated/protocol";
import { VoiceSettingsPage } from "./VoiceSettingsPage";

const base: VoiceLocalStatusResult = {
  state: "notInstalled",
  engineVersion: "1.13.8",
  modelId: "nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25",
  locale: "en-US",
  downloadBytes: 482_197_219,
  installedBytes: 694_157_312,
  downloadedBytes: 0,
  reason: null,
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function render(status = base, onChanged = vi.fn()) {
  vi.spyOn(bridgeApi, "voiceLocalStatus").mockResolvedValue(status);
  await act(async () => { root.render(<VoiceSettingsPage onError={vi.fn()} onChanged={onChanged} />); });
  return onChanged;
}

function button(label: string): HTMLButtonElement {
  const match = [...host.querySelectorAll("button")].find(item => item.textContent?.includes(label));
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

it("discloses the local model size, language, privacy, and license before setup", async () => {
  await render();
  expect(host.textContent).toContain("English (en-US)");
  expect(host.textContent).toContain("audio stays on this Mac");
  expect(host.textContent).toContain("460 MiB");
  expect(host.textContent).toContain("662 MiB");
  expect(host.textContent).toContain("NVIDIA Open Model License");
  expect(host.querySelector('a[href*="nvidia-open-model-license"]')).not.toBeNull();
  expect(button("Download and install")).toBeTruthy();
});

it("starts only from the explicit install action and reports progress", async () => {
  const setup = vi.spyOn(bridgeApi, "voiceLocalSetup").mockResolvedValue({
    ...base,
    state: "downloadingModel",
    downloadedBytes: 241_098_610,
  });
  await render();
  expect(setup).not.toHaveBeenCalled();
  await act(async () => { button("Download and install").click(); });
  expect(setup).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Downloading model");
  expect(host.querySelector("progress")?.value.toString()).toBe("50");
});

it("removes a ready installation only after confirmation", async () => {
  const changed = vi.fn();
  const remove = vi.spyOn(bridgeApi, "voiceLocalRemove").mockResolvedValue(base);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await render({ ...base, state: "ready", downloadedBytes: base.downloadBytes }, changed);
  await act(async () => { button("Remove local model").click(); });
  expect(remove).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await act(async () => { button("Remove local model").click(); });
  expect(remove).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenCalled();
});


it("refreshes composer availability when setup immediately reports ready", async () => {
  const changed = vi.fn();
  vi.spyOn(bridgeApi, "voiceLocalSetup").mockResolvedValue({ ...base, state: "ready" });
  await render(base, changed);
  await act(async () => { button("Download and install").click(); });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(button("Remove local model")).toBeTruthy();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

it("keeps installation actions hidden until availability is known and retries status errors", async () => {
  const pending = deferred<VoiceLocalStatusResult>();
  const status = vi.spyOn(bridgeApi, "voiceLocalStatus").mockReturnValueOnce(pending.promise).mockResolvedValue(base);
  await act(async () => root.render(<VoiceSettingsPage onError={vi.fn()} />));
  expect(host.querySelector('[role="status"][aria-label="Checking voice"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Download and install");
  await act(async () => pending.reject(new Error("offline")));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not check");
  await act(async () => button("Retry status").click());
  expect(status).toHaveBeenCalledTimes(2);
  expect(button("Download and install")).toBeTruthy();
});

it("ignores a stale poll after setup completes and never overlaps slow polls", async () => {
  vi.useFakeTimers();
  try {
    const pending = deferred<VoiceLocalStatusResult>();
    const initial = { ...base, state: "downloadingModel" as const };
    const status = vi.spyOn(bridgeApi, "voiceLocalStatus").mockResolvedValueOnce(initial).mockReturnValueOnce(pending.promise);
    await act(async () => root.render(<VoiceSettingsPage onError={vi.fn()} />));
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(status).toHaveBeenCalledTimes(2);
    await act(async () => pending.resolve({ ...base, state: "ready" }));
    expect(host.textContent).toContain("Try your microphone");
    expect(host.querySelector("progress")).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(status).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it("ignores an old retry response after a newer result removes the installation", async () => {
  vi.useFakeTimers();
  try {
    const pending = deferred<VoiceLocalStatusResult>();
    const changed = vi.fn();
    vi.spyOn(bridgeApi, "voiceLocalStatus").mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(pending.promise).mockResolvedValue({ ...base, state: "ready" });
    const remove = vi.spyOn(bridgeApi, "voiceLocalRemove").mockResolvedValue(base);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await act(async () => root.render(<VoiceSettingsPage onError={vi.fn()} onChanged={changed} />));
    await act(async () => button("Retry status").click());
    await act(async () => button("Retry status").click());
    await act(async () => button("Remove local model").click());
    expect(remove).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve({ ...base, state: "ready" }));
    expect(button("Download and install")).toBeTruthy();
    expect(host.textContent).not.toContain("Try your microphone");
    expect(changed).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it("refreshes composer availability when installed speech is discovered on opening settings", async () => {
  const changed = await render({ ...base, state: "ready" });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Try your microphone");
  expect(host.textContent).not.toContain("sherpa-onnx");
  await act(async () => button("Model details").click());
  expect(host.textContent).toContain("sherpa-onnx 1.13.8");
});

it("lists local Metal models and saves cloud provider API keys", async () => {
  const config = {
    provider: "local" as const,
    localModelId: "nemotron-3.5-asr-streaming-0.6b",
    cloudProvider: "deepgram" as const,
    cloudModelId: "nova-3",
    language: "auto",
    localModels: [
      {
        id: "nemotron-3.5-asr-streaming-0.6b",
        name: "Nemotron 3.5 Streaming 0.6B",
        family: "Nemotron",
        description: "True native streaming on Metal.",
        streaming: true,
        languages: ["en"],
        downloadBytes: 751_094_240,
        installed: true,
        active: true,
        license: "NVIDIA Open Model License",
        licenseUrl: "https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/",
      },
      {
        id: "sense-voice-small",
        name: "SenseVoice Small",
        family: "SenseVoice",
        description: "Compact multilingual model.",
        streaming: false,
        languages: ["zh", "en"],
        downloadBytes: 252_684_608,
        installed: false,
        active: false,
        license: "MIT",
        licenseUrl: "https://opensource.org/licenses/MIT",
      },
    ],
    cloudProviders: [
      {
        id: "deepgram" as const,
        name: "Deepgram",
        description: "Real-time WebSocket streaming.",
        hasApiKey: false,
        streaming: true,
        models: [
          { id: "nova-3", provider: "deepgram" as const, name: "Nova 3", description: "Flagship streaming.", streaming: true },
        ],
      },
    ],
  };
  vi.spyOn(bridgeApi, "voiceConfigGet").mockResolvedValue(config);
  const saveKey = vi.spyOn(bridgeApi, "voiceCloudKeySet").mockResolvedValue({
    ...config,
    cloudProviders: [{ ...config.cloudProviders[0], hasApiKey: true }],
  });
  await render({ ...base, state: "ready" });
  expect(host.textContent).toContain("Nemotron 3.5 Streaming 0.6B");
  expect(host.textContent).toContain("SenseVoice Small");
  const install = host.querySelector('button[aria-label="Install SenseVoice Small"]')!;
  expect(install.closest('[class*="grid-cols"]')?.textContent).toContain("Fast · Multilingual · 241 MiB");
  expect(host.textContent).toContain("Streaming · English · 716 MiB");
  expect(host.textContent).toContain("In use");
  expect(host.querySelector('button[aria-label="Remove Nemotron 3.5 Streaming 0.6B"]')).not.toBeNull();
  // The provider is chosen in one place.
  expect(host.querySelectorAll('[aria-label="Cloud provider"]')).toHaveLength(1);
  expect(host.querySelector('[role="radiogroup"][aria-label="Cloud transcription providers"]')).toBeNull();

  const input = host.querySelector('input[aria-label="Deepgram API key"]') as HTMLInputElement;
  expect(input).not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, "dg_live_secret");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { button("Save").click(); });
  expect(saveKey).toHaveBeenCalledWith("deepgram", "dg_live_secret");
  expect(host.textContent).toContain("Saved in Keychain");
  await act(async () => { [...host.querySelectorAll("button")].find(item => item.textContent === "Remove")!.click(); });
  expect(saveKey).toHaveBeenLastCalledWith("deepgram", undefined);
});

it("surfaces a failed non-active model install on that model's row while keeping the active model ready", async () => {
  const config = {
    provider: "local" as const,
    localModelId: "nemotron-3.5-asr-streaming-0.6b",
    cloudProvider: "deepgram" as const,
    cloudModelId: "nova-3",
    language: "auto",
    localModels: [
      {
        id: "nemotron-3.5-asr-streaming-0.6b",
        name: "Nemotron 3.5 Streaming 0.6B",
        family: "Nemotron",
        description: "True native streaming on Metal.",
        streaming: true,
        languages: ["en"],
        downloadBytes: 751_094_240,
        installed: true,
        active: true,
        license: "NVIDIA Open Model License",
        licenseUrl: "https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/",
      },
      {
        id: "sense-voice-small",
        name: "SenseVoice Small",
        family: "SenseVoice",
        description: "Compact multilingual model.",
        streaming: false,
        languages: ["zh", "en"],
        downloadBytes: 252_684_608,
        installed: false,
        active: false,
        license: "MIT",
        licenseUrl: "https://opensource.org/licenses/MIT",
      },
    ],
    cloudProviders: [],
  };
  vi.spyOn(bridgeApi, "voiceConfigGet").mockResolvedValue(config);
  await render({
    ...base,
    state: "failed",
    modelId: "sense-voice-small",
    reason: "Checksum mismatch while downloading model",
  });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Checksum mismatch");
  expect(host.textContent).toContain("Ready");
  expect(host.textContent).toContain("Retry");
});
