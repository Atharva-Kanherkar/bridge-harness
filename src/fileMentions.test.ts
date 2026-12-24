import { describe, expect, it } from "vitest";
import { appendFileMention, appendFileMentions, fileMentionQuery, formatFileMention, insertFileMention } from "./fileMentions";

describe("file mentions", () => {
  it("keeps simple paths readable", () => {
    expect(formatFileMention("src/App.tsx")).toBe("@src/App.tsx");
    expect(insertFileMention("review @App", "src/App.tsx")).toEqual({ text: "review @src/App.tsx ", caret: 20 });
  });

  it("JSON-quotes paths with spaces, Unicode, or punctuation", () => {
    const path = "文档/design spec #1.md";
    expect(formatFileMention(path)).toBe(`@${JSON.stringify(path)}`);
    expect(insertFileMention("review @des", path).text).toBe(`review @${JSON.stringify(path)} `);
  });

  it("appends a picked file without disturbing the draft", () => {
    // The user chose this from a dialog, so nothing is being replaced — their
    // words stay and the reference is added.
    expect(appendFileMention("look at this", "/Users/me/notes.md"))
      .toBe("look at this @/Users/me/notes.md ");
    // Spacing is handled rather than doubled.
    expect(appendFileMention("look at this ", "/tmp/a.txt")).toBe("look at this @/tmp/a.txt ");
    expect(appendFileMention("", "/tmp/a.txt")).toBe("@/tmp/a.txt ");
    // Several files in one pick, each a separate reference.
    const two = appendFileMentions("compare", ["/tmp/a.txt", "/Users/me/My Notes/b.md"]);
    expect(two).toBe(`compare @/tmp/a.txt @${JSON.stringify("/Users/me/My Notes/b.md")} `);
  });

  it("keeps an absolute path with spaces addressable", () => {
    const path = "/Users/me/Desktop/quarterly report.pdf";
    expect(formatFileMention(path)).toBe(`@${JSON.stringify(path)}`);
    expect(fileMentionQuery(`see @${JSON.stringify(path).slice(0, 12)}`)).toBeDefined();
  });

  it("reads active quoted and unquoted queries without matching emails", () => {
    expect(fileMentionQuery("review @src/Ap")).toBe("src/Ap");
    expect(fileMentionQuery('review @"design sp')).toBe("design sp");
    expect(fileMentionQuery('review @"a\\\"b')).toBe('a"b');
    expect(fileMentionQuery("email name@host")).toBeUndefined();
  });

  it("reads the mention the caret is in, not only one at the end", () => {
    const text = "compare @src/Ap with the old one";
    expect(fileMentionQuery(text)).toBeUndefined();
    expect(fileMentionQuery(text, 15)).toBe("src/Ap");
    expect(fileMentionQuery(text, 12)).toBe("src");
    expect(fileMentionQuery(text, 20)).toBeUndefined();
    expect(fileMentionQuery(text, 9, 15), "a selection is not a caret").toBeUndefined();
  });

  it("replaces only that mention and keeps the words after it", () => {
    const whole = { text: "compare @src/App.tsx with the old one", caret: "compare @src/App.tsx ".length };
    expect(insertFileMention("compare @src/Ap with the old one", "src/App.tsx", 15)).toEqual(whole);
    // From inside the token, its tail does not stay behind.
    expect(insertFileMention("compare @src/Ap with the old one", "src/App.tsx", 12)).toEqual(whole);
    expect(insertFileMention('see @"old na" now', "new.md", 9)).toEqual({ text: "see @new.md now", caret: 12 });
    // An open quote with no end takes nothing after the caret.
    expect(insertFileMention('see @"old\nnext line', "new.md", 9)).toEqual({ text: "see @new.md \nnext line", caret: 12 });
  });
});
