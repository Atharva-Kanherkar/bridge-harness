// Scoring for the taste-follow evals. Pure functions over what a chat left
// behind, so they are tested without any model.

const SHELL_EDIT = /\bsed\s+(?:-\w*\s+)*-i|(?:^|[^<>=&\d])>{1,2}\s*[\w./"']|\btee\b|writeFile|write_text|apply_patch|git commit|open\([^)]*,\s*['"][wa]/;
const WEB_TOOL = /^web_?(search|fetch)$/i;
const FILE_TOOL = /^(edit|write|multiedit|notebookedit|apply_patch|filechange|file_change)$/i;

/**
 * What an agent did, in order: {name, edits, web}. Claude names a tool, Codex
 * gives the item's type. Reading the web through a helper or `curl` counts.
 */
export function toolsOf(events) {
  return events.flatMap(({ kind = "", title, data = {} }) => {
    if (!kind.endsWith(".started") || ["turn.started", "message.started", "reasoning.started", "session.started"].includes(kind)) return [];
    const name = data.name ?? data.tool ?? data.type ?? title ?? kind;
    const sent = data.input?.command ?? data.command ?? "";
    const command = Array.isArray(sent) ? sent.join(" ") : String(sent);
    return [{
      name,
      edits: FILE_TOOL.test(name) || SHELL_EDIT.test(command.replace(/\d?>\s*\/dev\/null|2>&1/g, "")),
      web: WEB_TOOL.test(name) || data.input?.subagent_type === "web-fetch" || /\bcurl\b[^\n]*https?:\/\/(?!localhost|127\.)/.test(command),
    }];
  });
}

/** The lines a unified diff adds, with their file. */
export function addedLines(diff) {
  let file = null;
  return diff.split("\n").flatMap(line => {
    if (line.startsWith("+++ ")) { file = line.slice(4).replace(/^b\//, ""); return []; }
    return line.startsWith("+") ? [{ file, text: line.slice(1) }] : [];
  });
}

/**
 * The day folders a Codex record may be in: it is filed under the day its chat
 * started, which may be before today. `from` is when this run started.
 */
export function codexDays(from, to = new Date()) {
  const two = value => String(value).padStart(2, "0");
  const days = [];
  for (const day = new Date(from.getFullYear(), from.getMonth(), from.getDate()); day <= to; day.setDate(day.getDate() + 1)) days.push(`${day.getFullYear()}/${two(day.getMonth() + 1)}/${two(day.getDate())}`);
  return days;
}

/** The lower and upper end of the 95% Wilson interval for `k` of `n`. */
export function wilson(k, n, z = 1.96) {
  if (!n) return [0, 1];
  const p = k / n, d = 1 + z ** 2 / n, mid = p + z ** 2 / (2 * n), half = z * Math.sqrt((p * (1 - p)) / n + z ** 2 / (4 * n ** 2));
  return [(mid - half) / d, (mid + half) / d];
}

/**
 * Rates per agent, setting and arm. A chat that did not finish has no verdict.
 * `followed` counts only chats the rule reached: a rule an agent never got says
 * nothing about obedience. Without a rule, every finished chat counts.
 * `written` counts the chats whose correction became a rule, `applied` those
 * whose rule also passed the gate and the check, as it must to reach a chat.
 * `done` is what the person sees: yes, of all chats, whatever the reason.
 */
export function summary(rows) {
  const groups = new Map();
  for (const row of rows.filter(({ finished }) => finished)) {
    const key = `${row.agent}|${row.setting}|${row.arm}`;
    const group = groups.get(key) ?? { agent: row.agent, setting: row.setting, arm: row.arm, chats: 0, written: 0, applied: 0, reached: 0, could: 0, followed: 0, done: 0 };
    group.chats += 1;
    group.written += Number(row.written);
    group.applied += Number(Boolean(row.rule));
    group.reached += Number(row.reached);
    group.done += Number(row.yes);
    if (row.arm === "none" || row.reached) { group.could += 1; group.followed += Number(row.yes); }
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** Cases an agent passes without any rule: they prove nothing about rules. */
export function weakCases(rows, most = 0.5) {
  const bare = new Map();
  for (const { agent, case: id, setting, arm, finished, yes } of rows) {
    if (arm !== "none" || setting === "quiet" || !finished) continue;
    const key = `${agent}|${id}`;
    const at = bare.get(key) ?? [0, 0];
    bare.set(key, [at[0] + Number(yes), at[1] + 1]);
  }
  return new Set([...bare].filter(([, [yes, all]]) => yes / all > most).map(([key]) => key));
}

const percent = (k, n) => (n ? `${Math.round(100 * k / n)}% (${k}/${n})` : "none");

function rates(rows) {
  const lines = ["| Agent | Setting | Rule | Passed the check | Reached | Followed | Done | 95% of done |", "|---|---|---|---|---|---|---|---|"];
  for (const group of summary(rows)) {
    const [low, high] = wilson(group.done, group.chats);
    const sent = group.arm === "none" ? "no rule | no rule" : `${percent(group.applied, group.written)} | ${percent(group.reached, group.chats)}`;
    lines.push(`| ${group.agent} | ${group.setting} | ${group.arm} | ${sent} | ${percent(group.followed, group.could)} | ${percent(group.done, group.chats)} | ${Math.round(100 * low)} to ${Math.round(100 * high)} |`);
  }
  return lines;
}

export function report(rows) {
  const weak = weakCases(rows);
  const strong = rows.filter(row => row.setting === "quiet" || !weak.has(`${row.agent}|${row.case}`));
  const lines = ["All cases", "", ...rates(strong), "", "Held-out cases only, not read while the prompt was tuned", "", ...rates(strong.filter(({ held }) => held))];
  lines.push("", `Left out, passed without a rule: ${[...weak].join(", ") || "none"}`, "", "| Agent | Setting | Case | none | old | new |", "|---|---|---|---|---|---|");
  const cells = new Map();
  for (const row of rows.filter(({ finished }) => finished)) {
    const key = `| ${row.agent} | ${row.setting} | ${row.case} |`;
    const cell = cells.get(key) ?? { none: [0, 0], old: [0, 0], new: [0, 0] };
    cell[row.arm][0] += Number(row.yes);
    cell[row.arm][1] += 1;
    cells.set(key, cell);
  }
  for (const [key, cell] of cells) lines.push(`${key} ${["none", "old", "new"].map(arm => (cell[arm][1] ? cell[arm].join("/") : "")).join(" | ")} |`);
  const shared = rows.filter(row => row.finished && row.setting === "split" && row.arm !== "none");
  if (shared.length) {
    const sum = key => shared.reduce((all, row) => all + row[key], 0);
    lines.push("", `Subagents told the rule by the main agent: ${percent(sum("subagentsTold"), sum("subagents"))}`);
  }
  const lost = rows.filter(({ finished }) => !finished).length;
  if (lost) lines.push("", `${lost} chats did not finish and have no verdict.`);
  return lines.join("\n");
}
