// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Alert, AlertDescription, AlertTitle } from "./alert";
import { BlockAction } from "./block-action";
import { Button } from "./button";
import { RowButton } from "./row";

// Content opts back into text selection under the select-none app shell. The
// controls drawn inside that content (Copy, Retry, Show earlier output) must
// not, or a double click or drag paints their labels as selected text.
const selectable = (el: Element) => el.closest(".select-none, .select-text")?.classList.contains("select-text") === true;

describe("control primitives and text selection", () => {
  it.each([
    ["Button", <Button key="b">Retry</Button>],
    ["Button with a tooltip", <Button key="t" size="icon-xs" tooltip="Copy">C</Button>],
    ["RowButton", <RowButton key="r">Load earlier events</RowButton>],
    ["BlockAction", <BlockAction key="a">Copy</BlockAction>],
  ])("keeps a %s label out of a selection inside selectable content", (_name, control) => {
    const host = document.createElement("div");
    host.className = "select-text";
    host.innerHTML = renderToStaticMarkup(control);
    const button = host.querySelector("button");
    expect(button).not.toBeNull();
    expect(selectable(button!)).toBe(false);
  });

  // An alert's message is often an error people paste into a bug report; the
  // title and its actions stay chrome.
  it("keeps an alert's message selectable under a non-selectable shell, but not its title or actions", () => {
    const host = document.createElement("div");
    host.className = "select-none";
    host.innerHTML = renderToStaticMarkup(<Alert variant="error">
      <AlertTitle>Could not connect</AlertTitle>
      <AlertDescription><p>connection refused (os error 61)</p><Button>Retry</Button></AlertDescription>
    </Alert>);
    const message = [...host.querySelectorAll("p")].find(el => el.textContent === "connection refused (os error 61)")!;
    expect(selectable(message)).toBe(true);
    expect(selectable(host.querySelector('[data-slot="alert-title"]')!)).toBe(false);
    expect(selectable(host.querySelector("button")!)).toBe(false);
  });
});
