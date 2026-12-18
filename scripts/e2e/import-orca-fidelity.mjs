#!/usr/bin/env node

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const { ORACLE, BRIDGE_DUMP } = process.env;
if (!ORACLE || !BRIDGE_DUMP) throw new Error("Set ORACLE and BRIDGE_DUMP");
const norm = text => String(text ?? "").replace(/\s+/g, " ").trim();
const chats = JSON.parse(readFileSync(BRIDGE_DUMP, "utf8"));
const titles = JSON.parse(readFileSync(join(ORACLE, "titles.json"), "utf8"));

let passed = 0;
let total = 0;
for (const file of readdirSync(ORACLE).filter(name => name.endsWith(".json") && name !== "titles.json" && name !== "list.json").sort()) {
  const read = JSON.parse(readFileSync(join(ORACLE, file), "utf8"));
  if (!read.ok) continue;
  const id = read.result.orcaSessionId;
  total += 1;
  const shown = read.result.entries
    .filter(entry => entry.kind === "message" && (entry.role === "user" || entry.role === "assistant") && norm(entry.text))
    .map(entry => ({ role: entry.role, text: norm(entry.text) }));
  const chat = chats.find(item => item.orcaId === id);
  const problems = [];
  if (!chat) problems.push("no Bridge chat");
  else {
    if (norm(chat.title) !== norm(titles[id])) problems.push(`title ${JSON.stringify(chat.title)} is not Orca's ${JSON.stringify(titles[id])}`);
    let at = 0;
    for (const want of shown) {
      const found = chat.entries.findIndex((entry, index) => index >= at && entry.role === want.role && norm(entry.text).includes(want.text));
      if (found < 0) { problems.push(`missing ${want.role}: ${want.text.slice(0, 60)}`); break; }
      at = found + 1;
    }
  }
  const ok = problems.length === 0;
  if (ok) passed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${JSON.stringify(titles[id] ?? "")} (${shown.length} texts, ${chat?.source ?? "-"})${ok ? "" : `: ${problems.join("; ")}`}`);
}
const score = total ? Math.round((passed / total) * 100) : 0;
console.log(`SCORE ${passed}/${total} (${score}%)`);
process.exit(passed === total && total > 0 ? 0 : 1);
