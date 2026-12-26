// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { useLivePage } from "./useLivePage";

afterEach(() => { vi.restoreAllMocks(); });

it("names the page while it is in sight, and clears it once while hidden", async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const asked: (string | null)[] = [];
  vi.spyOn(bridgeApi, "setActivePage").mockImplementation(async ({ pageId }) => { asked.push(pageId ?? null); return { pageId: pageId ?? null, live: "live" }; });
  let move: () => void = () => undefined;
  function Page({ visible }: { visible: boolean }) {
    const presence = useLivePage("page-1", visible);
    move = () => presence.cursor({} as Parameters<typeof presence.cursor>[0]);
    return <p>{presence.live}</p>;
  }
  const root = createRoot(document.createElement("div"));
  const show = async (visible: boolean) => { await act(async () => root.render(<Page visible={visible} />)); };
  await show(true);
  expect(asked).toEqual(["page-1"]);
  await show(false);
  expect(asked).toEqual(["page-1", null]);
  // A caret moved by someone else's edit does not bring a hidden page back.
  move();
  expect(asked).toEqual(["page-1", null]);
  await show(true);
  expect(asked).toEqual(["page-1", null, "page-1"]);
  await act(async () => root.unmount());
  expect(asked).toEqual(["page-1", null, "page-1", null]);
});
