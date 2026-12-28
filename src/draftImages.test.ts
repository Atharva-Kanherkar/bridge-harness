import { describe, expect, it } from "vitest";
import { parseStoredAttachment } from "./draftImages";

const picture = { id: "1", mediaType: "image/png", dataUri: "data:image/png;base64,eA==" };
const window = { appName: "Notes", bundleId: "app.notes", windowTitle: "Plan", text: null };

describe("parseStoredAttachment", () => {
  it("reads back an image and an appshot, with or without its picture and text", () => {
    for (const attachment of [picture, { ...picture, window }, { ...picture, dataUri: "", window: { ...window, text: "words" } }]) {
      expect(parseStoredAttachment(attachment)).toEqual(attachment);
    }
  });

  it("refuses a record that is not an attachment", () => {
    for (const value of [null, "x", {}, { ...picture, id: 1 }, { ...picture, dataUri: "https://example.com/a.png" }, { ...picture, dataUri: "" }, { ...picture, window: { ...window, text: 4 } }]) {
      expect(parseStoredAttachment(value)).toBeUndefined();
    }
  });
});
