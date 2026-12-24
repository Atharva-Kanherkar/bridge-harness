import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { NoticeSlot } from "./app-page";

it("moves floating notices left of a native page, and only then", () => {
  // React 18 warns that a layout effect does nothing on the server.
  const warned = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(renderToStaticMarkup(<NoticeSlot floating clearRight={440} />)).toContain("right:452px");
  expect(renderToStaticMarkup(<NoticeSlot floating />)).not.toContain("style=");
  warned.mockRestore();
});
