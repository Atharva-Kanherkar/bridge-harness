import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { fromBase64, toBase64 } from "../src/bytes";

// The same constants sit in src-tauri/bridge-core/src/cloud_sync/tests/notes.rs,
// which checks them with yrs: the Mac and the Worker read each other's updates.
const FROM_YJS = "AQKSIQAEAQRib2R5DmhlbGxvIGZyb20geWpzKAEFcHJvcHMFdGl0bGUBdwtNYWRlIGluIHlqcwA=";
const FROM_YRS = "AQGTIQAEAQRib2R5DmhlbGxvIGZyb20geXJzAA==";

describe("yjs and yrs", () => {
  it("writes the bytes the Mac test expects", () => {
    const doc = new Y.Doc();
    doc.clientID = 4242;
    doc.getText("body").insert(0, "hello from yjs");
    doc.getMap("props").set("title", "Made in yjs");
    expect(toBase64(Y.encodeStateAsUpdate(doc))).toBe(FROM_YJS);
  });

  it("reads and merges what yrs wrote, as compaction does", () => {
    const yrs = fromBase64(FROM_YRS);
    const yjs = fromBase64(FROM_YJS);
    if (!yrs || !yjs) throw new Error("fixture is not base64");
    const doc = new Y.Doc();
    Y.applyUpdate(doc, yrs);
    expect(doc.getText("body").toString()).toBe("hello from yrs");
    const merged = new Y.Doc();
    Y.applyUpdate(merged, Y.mergeUpdates([yrs, yjs]));
    const words = merged.getText("body").toString();
    expect(words).toContain("hello from yrs");
    expect(words).toContain("hello from yjs");
    expect(merged.getMap("props").get("title")).toBe("Made in yjs");
  });
});
