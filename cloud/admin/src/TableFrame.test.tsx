// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { TableFrame } from "./TableFrame";
import { cleanup, render } from "./test/harness";

const table = (
  <TableFrame label="Seats" busy={false}>
    <table aria-label="Seats">
      <tbody>
        <tr>
          <td>Ada</td>
        </tr>
      </tbody>
    </table>
  </TableFrame>
);
const scroller = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-slot="table-frame"]')!;

/** jsdom lays nothing out, so a test says how wide the frame and its table are. */
async function lay(element: HTMLElement, clientWidth: number, scrollWidth: number, scrollLeft = 0) {
  await act(async () => {
    Object.defineProperties(element, { clientWidth: { value: clientWidth, configurable: true }, scrollWidth: { value: scrollWidth, configurable: true } });
    element.scrollLeft = scrollLeft;
    element.dispatchEvent(new Event("scroll"));
  });
}

afterEach(cleanup);

describe("table frame", () => {
  it("is a plain frame around a table that fits", async () => {
    const host = await render(table);
    expect(scroller(host).hasAttribute("tabindex")).toBe(false);
    expect(scroller(host).hasAttribute("role")).toBe(false);
    expect(host.querySelector('[aria-hidden="true"]')).toBeNull();
  });

  it("lets the keyboard scroll a wider table, and marks the edge with more behind it until the end", async () => {
    const host = await render(table);
    await lay(scroller(host), 300, 900);
    expect(scroller(host).getAttribute("tabindex")).toBe("0");
    expect(scroller(host).getAttribute("role")).toBe("region");
    expect(scroller(host).getAttribute("aria-label")).toBe("Seats, scrolls sideways");
    expect(host.querySelector('[aria-hidden="true"]')).not.toBeNull();
    await lay(scroller(host), 300, 900, 600);
    expect(host.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(scroller(host).getAttribute("tabindex")).toBe("0");
  });
});
