// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProofGetResult } from "../../protocol/generated/protocol";
import { GATE_LOG, PUSHED_HEAD, evidenceBytesFixture, proofFixture } from "./cockpitFixture";
import { ProofAttestationPage, type ProofApi } from "./ProofAttestationPage";

const openExternalUrl = vi.hoisted(() => vi.fn(async (_url: string) => {}));
vi.mock("../../externalLinks", () => ({ openExternalUrl }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  openExternalUrl.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function fakeApi(proof: ProofGetResult = proofFixture()) {
  const calls: string[] = [];
  const api: ProofApi = {
    factoryProof: vi.fn(async (taskId: string) => { calls.push(`proof:${taskId}`); return structuredClone(proof); }),
    factoryEvidence: vi.fn(async (artifactId: string) => {
      calls.push(`evidence:${artifactId}`);
      const artifact = proof.artifacts.find(item => item.id === artifactId);
      if (!artifact) throw new Error("not found");
      return evidenceBytesFixture(artifact);
    }),
    factoryEvidenceLink: vi.fn(async (artifactId: string) => {
      calls.push(`link:${artifactId}`);
      return { url: `https://cloud.test/v1/evidence/own_1/${artifactId}?exp=1&sig=s`, expiresAt: "2026-12-06T10:20:00Z" };
    }),
  };
  return { api, calls };
}

async function settle() {
  await act(async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve(); });
}

async function render(api: ProofApi) {
  act(() => root.render(<ProofAttestationPage taskId="t-schema" api={api} />));
  await settle();
}

const q = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector);
const button = (label: string) => q<HTMLButtonElement>(`button[aria-label="${label}"]`);

async function click(element: Element | null) {
  expect(element).not.toBeNull();
  act(() => (element as HTMLElement).click());
  await settle();
}

describe("ProofAttestationPage", () => {
  it("shows the nine-dimension matrix, the attestation badge and the evidence list", async () => {
    const { api } = fakeApi();
    await render(api);
    expect(q('[aria-label="Attestation: Attested"]')).not.toBeNull();
    expect(container.textContent).toContain("4f1c2a9be07d");
    expect(container.textContent).toContain("key 7c3f9a12d4e8");
    expect(container.querySelectorAll('[aria-label="Checks"] > li')).toHaveLength(9);
    const rows = [...container.querySelectorAll('[aria-label="Artifacts"] button')].map(row => row.getAttribute("aria-label"));
    expect(rows).toEqual(["gate-unit.log, log", "junit.xml, junit", "signup.png, screenshot", "checkout.webm, video", "trace.zip, archive"]);
    expect(container.textContent).toContain("2 redacted (email, known)");
    expect(container.textContent).toContain("Upload refused");
    expect(q('[aria-label="Stale attestation"]')).toBeNull();
  });

  it("opens the first artifact as text and switches to images, video and archives", async () => {
    const { api, calls } = fakeApi();
    await render(api);
    expect(q('pre[aria-label="gate-unit.log contents"]')?.textContent).toBe(GATE_LOG);
    expect(button("gate-unit.log, log")?.getAttribute("aria-pressed")).toBe("true");

    await click(button("signup.png, screenshot"));
    const image = q<HTMLImageElement>('img[alt="signup.png"]');
    expect(image?.src.startsWith("data:image/png;base64,")).toBe(true);
    expect(q("pre")).toBeNull();

    await click(button("checkout.webm, video"));
    expect(q<HTMLVideoElement>('video[aria-label="checkout.webm"]')?.src.startsWith("data:video/webm;base64,")).toBe(true);

    await click(button("trace.zip, archive"));
    expect(container.textContent).toContain("npx playwright show-trace");
    expect(calls).toEqual(["proof:t-schema", "evidence:ev-log", "evidence:ev-shot", "evidence:ev-video", "evidence:ev-trace"]);
  });

  it("opens an uploaded artifact in Bridge Cloud and offers nothing for a local one", async () => {
    const { api, calls } = fakeApi();
    await render(api);
    await click([...container.querySelectorAll("button")].find(item => item.textContent?.includes("Open in Bridge Cloud")) ?? null);
    expect(calls).toContain("link:ev-log");
    expect(openExternalUrl).toHaveBeenCalledWith("https://cloud.test/v1/evidence/own_1/ev-log?exp=1&sig=s");

    await click(button("junit.xml, junit"));
    expect(container.textContent).not.toContain("Open in Bridge Cloud");
  });

  it("puts a blocking banner on a stale attestation", async () => {
    const { api } = fakeApi(proofFixture(true));
    await render(api);
    const banner = q('[aria-label="Stale attestation"]');
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toContain("Don't merge yet.");
    expect(banner?.textContent).toContain(`but the pull request is on ${PUSHED_HEAD.slice(0, 12)}`);
    expect(q('[aria-label="Attestation: Attestation stale"]')).not.toBeNull();
  });

  it("says when there is no evidence and when the proof cannot be read", async () => {
    const empty = proofFixture();
    empty.artifacts = [];
    await render(fakeApi(empty).api);
    expect(container.textContent).toContain("The verifier kept no artifacts for this commit.");

    act(() => root.unmount());
    root = createRoot(container);
    const failing: ProofApi = { ...fakeApi().api, factoryProof: vi.fn(async () => { throw new Error("That task does not exist."); }) };
    await render(failing);
    expect(q('[role="alert"]')?.textContent).toBeTruthy();
  });
});
