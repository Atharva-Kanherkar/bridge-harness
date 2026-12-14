import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Alert } from "./alert";

const classesOf = (html: string) => html.match(/class="([^"]*)"/)![1]!.split(" ");

describe("Alert", () => {
  it("draws its variant's tint on the page", () => {
    const classes = classesOf(renderToStaticMarkup(<Alert variant="warning" />));
    expect(classes).toEqual(expect.arrayContaining(["bg-warning/4", "border-warning/32", "px-3.5", "py-3"]));
    expect(classes).not.toContain("u-glass-liquid");
  });

  it("swaps the tint for glass when it floats, and keeps the variant's border", () => {
    const classes = classesOf(renderToStaticMarkup(<Alert variant="warning" glass size="sm" />));
    expect(classes).toEqual(expect.arrayContaining(["u-glass-liquid", "bg-popover/55", "reduced-transparency:bg-popover", "border-warning/32", "py-1.5"]));
    expect(classes).not.toContain("bg-warning/4");
    expect(classes).not.toContain("py-3");
  });
});
