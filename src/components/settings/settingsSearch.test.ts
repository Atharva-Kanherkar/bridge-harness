import { describe, expect, it } from "vitest";
import { filterSettingsRows, PAGE_ROWS, rankSettingsRows, searchDestination, SETTINGS_ROWS, SYNC_ROWS, type SearchableRow } from "./settingsSearch";
import { ALL_PAGES } from "./sections";

const rows: SearchableRow[] = [
  { page: "permissions", label: "Auto-approve provider permissions", description: "Accept provider permission requests automatically" },
  { page: "composer", label: "Suggestion model", description: "Which model writes the inline continuation" },
  { page: "codingAgents", label: "OpenCode", description: "Bridge-managed · 1.18.3", target: { kind: "harness", id: "opencode" } },
  { page: "codingAgents", label: "Codex", description: "Your own install", target: { kind: "harness", id: "codex" } },
];

describe("filterSettingsRows", () => {
  it("returns every row, grouped in rail order, when the query is empty", () => {
    const groups = filterSettingsRows("", rows);
    expect(groups.map(group => group.page)).toEqual(["composer", "codingAgents", "permissions"]);
    expect(groups.flatMap(group => group.rows)).toHaveLength(4);
  });

  it("matches on the row label and description, case-insensitively", () => {
    expect(filterSettingsRows("opencode", rows)[0].rows.map(row => row.label)).toEqual(["OpenCode"]);
    expect(filterSettingsRows("inline continuation", rows).flatMap(group => group.rows.map(row => row.label))).toEqual(["Suggestion model"]);
    expect(filterSettingsRows("  AUTO-APPROVE ", rows)[0].rows[0].label).toBe("Auto-approve provider permissions");
  });

  it("names the page each hit belongs to", () => {
    const groups = filterSettingsRows("install", rows);
    expect(groups[0].pageLabel).toBe("Coding agents");
  });

  it("returns nothing rather than everything when nothing matches", () => {
    expect(filterSettingsRows("zzzz", rows)).toEqual([]);
  });
});

describe("the search index", () => {
  it("finds every page by its name", () => {
    expect(PAGE_ROWS.map(row => row.page)).toEqual(ALL_PAGES);
  });

  it("gives every fixed row a unique anchor id", () => {
    const ids = SETTINGS_ROWS.map(row => row.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // Contract: testing/feat-plain-browser-only.md. Browser clones are off.
  it("offers no browser clone rows", () => {
    for (const query of ["clone", "cookies", "browser copies"]) expect(filterSettingsRows(query, [...PAGE_ROWS, ...SETTINGS_ROWS])).toEqual([]);
  });

  it("finds the inline suggestion model on Typing & search, not on Models", () => {
    expect(filterSettingsRows("suggestion", SETTINGS_ROWS).map(group => group.page)).toEqual(["composer", "everywhere"]);
  });

  it("finds every Everywhere control on the Everywhere page", () => {
    for (const query of ["tab twice", "screen shares", "connectors in everywhere", "everywhere history", "practice field"]) {
      expect(filterSettingsRows(query, SETTINGS_ROWS).map(group => group.page)).toEqual(["everywhere"]);
    }
  });

  it("finds Input while running on New chats, the only place it is set", () => {
    const groups = filterSettingsRows("while running", SETTINGS_ROWS);
    expect(groups.map(group => group.page)).toEqual(["chatDefaults"]);
    expect(filterSettingsRows("active-turn", [...PAGE_ROWS, ...SETTINGS_ROWS])).toEqual([]);
  });

  it("finds the early compaction switch on Coding agents", () => {
    const groups = filterSettingsRows("compaction", [...PAGE_ROWS, ...SETTINGS_ROWS]);
    expect(groups.map(group => group.page)).toEqual(["codingAgents"]);
    expect(groups[0].rows.map(row => [row.id, row.label])).toEqual([["early-compaction", "Early compaction"]]);
  });
});

it("leaves the reviewer settings to the Reviews app", () => {
  expect(SETTINGS_ROWS.map(entry => entry.id)).not.toContain("reviewer");
  expect(SETTINGS_ROWS.map(entry => entry.id)).not.toContain("review-jobs");
});

// Issue #1547 §7: a setting named for the query comes before one that only
// mentions it.
describe("rankSettingsRows", () => {
  const index = [...PAGE_ROWS, ...SETTINGS_ROWS, ...SYNC_ROWS];

  it("puts every control named for the query before one that only mentions it", () => {
    const { named, mentioned } = rankSettingsRows("model", index);
    const names = named.map(row => row.label);
    expect(names).toEqual(expect.arrayContaining(["Default model", "Search model", "Suggestion model", "Everywhere model", "Models"]));
    expect(names.every(label => label.toLowerCase().includes("model"))).toBe(true);
    const mentions = mentioned.map(row => row.label);
    expect(mentions).toEqual(expect.arrayContaining(["Show thinking", "Local dictation", "Search deeper", "When a usage limit stops a chat"]));
    expect(mentions.some(label => label.toLowerCase().includes("model"))).toBe(false);
  });

  it("breaks ties by page order, keeping each page's own order", () => {
    const { named } = rankSettingsRows("model", index);
    expect(named.map(row => row.label)).toEqual(["Suggestion model", "Search model", "Everywhere model", "Default model", "Models", "Available models"]);
  });

  it("puts an exact name first, whatever its page", () => {
    const rows: SearchableRow[] = [
      { page: "composer", label: "Search model", description: "Which Claude model chat search uses" },
      { page: "updates", label: "Model", description: "An exact name late in the rail" },
      { page: "general", label: "Show thinking", description: "Draw or hide the model's reasoning" },
    ];
    const { named, mentioned } = rankSettingsRows("  MODEL ", rows);
    expect(named.map(row => row.label)).toEqual(["Model", "Search model"]);
    expect(mentioned.map(row => row.label)).toEqual(["Show thinking"]);
  });

  it("keeps a harness or an agent from the user's own setup", () => {
    expect(rankSettingsRows("codex", rows).named.map(row => row.target?.id)).toEqual(["codex"]);
    expect(rankSettingsRows("bridge-managed", rows).mentioned.map(row => row.target?.id)).toEqual(["opencode"]);
  });

  it("returns nothing for an empty query, which keeps the rail's own grouping", () => {
    expect(rankSettingsRows("   ", index)).toEqual({ named: [], mentioned: [] });
  });

  it("names where a hit lands, and says when it is the page itself", () => {
    expect(searchDestination(SETTINGS_ROWS.find(row => row.id === "default-model")!)).toBe("New chats");
    expect(searchDestination(PAGE_ROWS.find(row => row.page === "models")!)).toBe("Models · Page");
    expect(searchDestination(rows[2])).toBe("Coding agents");
  });
});
