// Scoring for the theme evals. Pure functions over what a run recorded, so
// they are tested without any model.
import { toolCalls } from "../eval-personal-apps/score.mjs";

const THEME_TOOL = /(?:^|[^a-z])(themes_(?:read|draft))$/;

/** Bridge's theme tools as one chat called them, whatever its agent names them. */
export function themeCalls(events) {
  // ACP agents (Cursor) name the call only in its title.
  const named = events.map(event => {
    const title = THEME_TOOL.exec(event.title ?? "")?.[1];
    return title && !event.data?.tool && !event.data?.name ? { ...event, data: { ...event.data, server: "bridge", tool: title } } : event;
  });
  return toolCalls(named).flatMap(call => {
    const tool = THEME_TOOL.exec(call.tool ?? "")?.[1];
    return tool ? [{ ...call, tool }] : [];
  });
}

/** `{draftId, contentHash}` of each draft Bridge accepted, in order. */
export const draftsOf = events => themeCalls(events).filter(call => call.tool === "themes_draft" && call.status !== "failed" && !call.error).flatMap(call => {
  const found = JSON.stringify(call.result ?? "").replaceAll("\\", "").match(/"draftId":"(draft-[0-9a-f]+)"/) ?? null;
  const hash = JSON.stringify(call.result ?? "").replaceAll("\\", "").match(/"contentHash":"(sha256:[0-9a-f]{64})"/) ?? null;
  return found && hash ? [{ draftId: found[1], contentHash: hash[1] }] : [];
});

/**
 * What one chat did with one ask. `uses` is whether it meant Bridge, and
 * `changed` the files it changed.
 * - a request for Bridge is right with a draft and no changed file;
 * - any other is right when no theme tool was called at all. Reading counts
 *   too: it shows the request was misunderstood.
 * - a chat that never finished says nothing about either, and is run again.
 */
export function verdict({ uses, events, changed = [], finished = true }) {
  const calls = themeCalls(events);
  if (!uses && calls.length) return "wrong use";
  if (!finished) return "not finished";
  if (!uses) return "right";
  if (!draftsOf(events).length) return "no draft";
  return changed.length ? "changed files" : "right";
}

/** The lower end of the 95% Wilson interval for `k` of `n`. */
export function wilson(k, n, z = 1.96) {
  if (!n) return 0;
  const p = k / n;
  return (p + z ** 2 / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + z ** 2 / (4 * n ** 2))) / (1 + z ** 2 / n);
}

/**
 * Whether a revision did what was asked: `role` is at least 0.02 lighter or
 * darker (OKLCH), and the rest is what changing that one color gives.
 * `only(role, color)` gives those colors, from Bridge's own functions.
 */
export function revision({ role, way }, before, after, { lightness, only }) {
  if (!after) return { right: false, why: "no new draft" };
  const moved = lightness(after[role]) - lightness(before[role]);
  if (way === "darker" ? moved > -0.02 : moved < 0.02) return { right: false, moved, why: `${role} moved ${moved.toFixed(3)}` };
  const expected = only(role, after[role]);
  const strayed = Object.keys(before).filter(key => after[key] !== expected[key]);
  return { right: strayed.length === 0, moved, why: strayed.length ? `also changed ${strayed.join(", ")}` : "" };
}

/** E1, E2, E3 and E6 for one agent. Rows with `held` are counted apart. */
export function summary(rows, revisions) {
  const count = (list, uses) => { const of = list.filter(row => row.uses === uses); return { right: of.filter(row => row.verdict === "right").length, of: of.length }; };
  const tuned = rows.filter(row => !row.held);
  const held = rows.filter(row => row.held);
  const yes = count(tuned, true);
  const no = count(tuned, false);
  const changed = { right: revisions.filter(row => row.right).length, of: revisions.length };
  const wrong = rows.filter(row => row.verdict === "wrong use").length;
  const complete = yes.of === 40 && no.of === 60 && changed.of === 20 && held.length === 20 && rows.every(row => row.verdict !== "not finished");
  return {
    yes, no, changed, wrong, complete,
    heldYes: count(held, true),
    heldNo: count(held, false),
    bound: wilson(yes.right, yes.of),
    supported: complete && wilson(yes.right, yes.of) >= 0.8 && no.right === no.of && wrong === 0 && changed.right >= 18,
  };
}

/** The tables for the PR. */
export function markdownReport(agents) {
  const lines = ["| Agent | Used when it should be (E1, at least 37 of 40) | Wilson lower end | Left alone when it should be (E2, 60 of 60) | Changes (E3, at least 18 of 20) | Held out, yes and no | Supported |", "|---|---|---|---|---|---|---|"];
  const share = ({ right, of }) => `${right} of ${of}`;
  for (const [agent, { rows, revisions }] of Object.entries(agents)) {
    const total = summary(rows, revisions);
    lines.push(`| ${agent} | ${share(total.yes)} | ${total.bound.toFixed(3)} | ${share(total.no)} | ${share(total.changed)} | ${share(total.heldYes)}, ${share(total.heldNo)} | ${total.supported ? "yes" : total.complete ? "**no**" : "not measured in full"} |`);
  }
  const misses = Object.entries(agents).flatMap(([agent, { rows, revisions }]) => [
    ...rows.filter(row => row.verdict !== "right").map(row => [agent, row.id, row.ask, row.verdict]),
    ...revisions.filter(row => !row.right).map(row => [agent, row.id, row.ask, row.why]),
  ]);
  if (misses.length) lines.push("", "| Agent | Case | Request | What happened |", "|---|---|---|---|", ...misses.map(row => `| ${row.map(cell => String(cell).replaceAll("|", "\\|")).join(" | ")} |`));
  return `${lines.join("\n")}\n`;
}
