// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../api", () => ({ backendMode: () => "tauri" }));
vi.mock("../machines", () => ({ shownMachine: () => ({ id: "m1", name: "devbox", address: "me@devbox" }) }));

import { pickPath } from "../pathPicker";
import { PathPrompt } from "./PathPrompt";

it("answers a question that another one or the end of the screen replaces", async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<PathPrompt />));
  let first!: Promise<string | null>;
  let second!: Promise<string | null>;
  await act(async () => { first = pickPath({ title: "First" }, ""); });
  await act(async () => { second = pickPath({ title: "Second" }, ""); });
  expect(await first).toBeNull();
  expect(document.body.textContent).toContain("Second");
  await act(async () => root.unmount());
  expect(await second).toBeNull();
});
