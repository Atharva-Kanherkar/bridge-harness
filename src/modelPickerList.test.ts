import { describe, expect, it } from "vitest";
import { chatAdapters, favoriteModelRows, modelGroups } from "./modelPickerList";
import { parseModelFavorites, toggleModelFavorite } from "./modelFavoriteList";

const claude = { id: "claude", label: "Claude", capabilities: ["messages"], models: [{ id: "opus", label: "Opus", tier: "frontier" }, { id: "haiku", label: "Haiku", tier: "fast" }] };
const terminal = { id: "shell", label: "Shell", capabilities: [], models: [] };
const accounts = [{ harness: "claude", id: "work", label: "Work" }] as never;

describe("model picker list", () => {
  it("lists only chat runtimes", () => {
    expect(chatAdapters([claude, terminal] as never).map(item => (item as { id: string }).id)).toEqual(["claude"]);
  });

  it("groups each account and filters by model or group name", () => {
    expect(modelGroups([claude] as never, accounts, "").map(group => group.label)).toEqual(["Claude", "Claude · Work"]);
    expect(modelGroups([claude] as never, accounts, "hai").map(group => group.models.map(model => model.id))).toEqual([["haiku"], ["haiku"]]);
    expect(modelGroups([claude] as never, accounts, "work").map(group => [group.label, group.models.length])).toEqual([["Claude · Work", 2]]);
  });

  it("skips a favorite whose model or account is gone", () => {
    const favorites = parseModelFavorites(JSON.stringify([
      { harness: "claude", model: "opus", account: null },
      { harness: "claude", model: "gone", account: null },
      { harness: "claude", model: "haiku", account: "old" },
      { harness: "claude", model: "opus", account: null },
      "junk",
    ]));
    expect(favorites).toHaveLength(3);
    expect(favoriteModelRows(favorites, [claude] as never, accounts, "").map(row => row.option.id)).toEqual(["opus"]);
  });

  it("stars and unstars a model", () => {
    const starred = toggleModelFavorite([], { harness: "claude", model: "opus", account: null });
    expect(starred).toEqual([{ harness: "claude", model: "opus", account: null }]);
    expect(toggleModelFavorite(starred, { harness: "claude", model: "opus", account: null })).toEqual([]);
  });
});
