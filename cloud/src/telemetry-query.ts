/**
 * One read-only SQL question over an organization's agent telemetry (#1438).
 *
 * An agent's `sql_select` reaches here. Nothing is filtered by keyword: the
 * statement is tokenized and must be exactly one `SELECT` (or a `WITH` that
 * ends in one) whose every relation is one of the views below or a CTE named
 * at its top, whose every function is on an allowlist, and which names
 * nothing the store itself holds. The views are built for each request from
 * the caller's #1428 access and prepended as CTEs, so a row the caller may
 * not see never reaches the query. The store wraps the statement, caps it at
 * {@link QUERY_LIMITS.rows} rows, and the Worker gives it a time budget.
 */

/** Rows a query may return, the Worker's time budget, and the statement's size. */
export const QUERY_LIMITS = { rows: 1000, budgetMs: 2000, maxChars: 8000, maxRelations: 8, maxResponseBytes: 2 * 1024 * 1024 } as const;

/** Mutable for tests that need a query to run past its budget. */
export const QUERY_BUDGET = { ms: QUERY_LIMITS.budgetMs as number };

/** The views a query may name, with the columns each has, for the tool's description and errors. */
export const VIEWS = {
  v_rollup_daily: [
    "day",
    "person_id",
    "harness",
    "model",
    "repo",
    "billing_mode",
    "sessions",
    "turns",
    "uncached_input",
    "cache_read",
    "cache_write",
    "output",
    "reasoning",
    "tokens",
    "billed_microusd",
    "api_equivalent_microusd",
    "reported_microusd",
    "estimated_microusd",
    "cost_microusd",
    "unpriced_turns",
    "active_minutes",
    "outside_turns",
    "outside_microusd",
  ],
  v_sessions: [
    "person_id",
    "session_id",
    "harness",
    "repo",
    "started_at",
    "ended_at",
    "turns",
    "tokens_total",
    "estimated_microusd",
    "tool_calls",
    "tool_failures",
    "denials",
    "outside",
  ],
  v_tools: ["day", "person_id", "harness", "kind", "server", "tool", "calls", "failures", "duration_ms", "timed"],
  v_quota: ["day", "person_id", "harness", "quota_window", "readings", "peak_percent", "five_hour_caps"],
  v_seats: ["seat_id", "person_id", "harness", "plan", "plan_label", "monthly_microusd", "billing_source", "started_on", "ended_on"],
  v_people: ["person_id", "name", "email", "team_ids", "team_names"],
} as const;

export type ViewName = keyof typeof VIEWS;
export const VIEW_NAMES = Object.keys(VIEWS) as ViewName[];
/** Every column of every view: a store table may share one's name (`sessions`), and that is no reference to it. */
const VIEW_COLUMNS = new Set<string>(Object.values(VIEWS).flat());

/** Functions a query may call. Readers and arithmetic only: nothing that writes, sizes memory, or reads the engine. */
export const FUNCTIONS = new Set([
  // Aggregates and windows.
  "avg",
  "count",
  "group_concat",
  "max",
  "min",
  "sum",
  "total",
  "string_agg",
  "row_number",
  "rank",
  "dense_rank",
  "percent_rank",
  "cume_dist",
  "ntile",
  "lag",
  "lead",
  "first_value",
  "last_value",
  "nth_value",
  // Scalars.
  "abs",
  "coalesce",
  "ifnull",
  "iif",
  "if",
  "nullif",
  "instr",
  "length",
  "lower",
  "upper",
  "ltrim",
  "rtrim",
  "trim",
  "replace",
  "substr",
  "substring",
  "round",
  "sign",
  "typeof",
  "unicode",
  "like",
  "glob",
  // Dates.
  "date",
  "time",
  "datetime",
  "julianday",
  "unixepoch",
  "strftime",
  // Math.
  "ceil",
  "ceiling",
  "floor",
  "trunc",
  "ln",
  "log",
  "log10",
  "log2",
  "exp",
  "pow",
  "power",
  "sqrt",
  "mod",
  "pi",
  // JSON readers, for v_people's team lists.
  "json",
  "json_array",
  "json_array_length",
  "json_extract",
  "json_object",
  "json_type",
  "json_valid",
  "json_group_array",
  "json_group_object",
  "json_each",
  "json_tree",
]);

/** Functions that may stand where a table does. */
const TABLE_FUNCTIONS = new Set(["json_each", "json_tree"]);

/**
 * Keywords that can be followed by `(` as syntax rather than as a call. An
 * identifier before `(` that is neither one of these nor an allowed function
 * is refused.
 */
const SYNTAX_BEFORE_PAREN = new Set([
  "all",
  "and",
  "as",
  "between",
  "by",
  "case",
  "cast",
  "distinct",
  "else",
  "escape",
  "except",
  "exists",
  "filter",
  "from",
  "having",
  "in",
  "intersect",
  "is",
  "join",
  "limit",
  "materialized",
  "not",
  "offset",
  "on",
  "or",
  "over",
  "select",
  "then",
  "union",
  "using",
  "values",
  "when",
  "where",
  "window",
]);

/** Words that strictly end a FROM clause at the same depth (outside `.col` or `AS`). */
const STRICT_FROM_ENDS = new Set(["where", "having", "limit", "union", "intersect", "except", "select"]);
/** Keywords that end a FROM clause only when followed by `BY`. */
const BY_FROM_ENDS = new Set(["group", "order"]);

export type TokenKind = "word" | "quoted" | "string" | "number" | "op";

export interface Token {
  kind: TokenKind;
  /** Lower-cased for words and quoted identifiers; the literal's value for strings. */
  text: string;
  at: number;
}

/** Why a statement was refused. `detail` names the rule, never the caller's text. */
export class QueryRefused extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

function refuse(detail: string): never {
  throw new QueryRefused(detail);
}

const isWordStart = (code: number) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128;
const isWordPart = (code: number) => isWordStart(code) || (code >= 48 && code <= 57) || code === 36;
const isDigit = (code: number) => code >= 48 && code <= 57;

const OPERATORS = ["||", "<<", ">>", "<=", ">=", "==", "!=", "<>", "->>", "->", "*", "/", "%", "+", "-", "&", "|", "<", ">", "=", ".", ",", "(", ")", ";", "~"];

/** SQLite's tokens, with comments and whitespace dropped. Anything it cannot place is refused. */
export function tokenize(sql: string): Token[] {
  if (sql.includes("\0")) refuse("a NUL byte");
  const tokens: Token[] = [];
  let i = 0;
  const quoted = (close: string, kind: "quoted" | "string") => {
    const start = i;
    i += 1;
    let text = "";
    for (;;) {
      if (i >= sql.length) refuse(kind === "string" ? "an unterminated string" : "an unterminated quoted name");
      const ch = sql[i];
      if (ch === close) {
        if (close !== "]" && sql[i + 1] === close) {
          text += close;
          i += 2;
          continue;
        }
        i += 1;
        break;
      }
      text += ch;
      i += 1;
    }
    tokens.push({ kind, text: kind === "quoted" ? text.toLowerCase() : text, at: start });
  };
  while (i < sql.length) {
    const code = sql.charCodeAt(i);
    const ch = sql[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i += 1;
    } else if (ch === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end + 1;
    } else if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) refuse("an unterminated comment");
      i = end + 2;
    } else if (ch === "'") {
      quoted("'", "string");
    } else if (ch === '"') {
      quoted('"', "quoted");
    } else if (ch === "`") {
      quoted("`", "quoted");
    } else if (ch === "[") {
      quoted("]", "quoted");
    } else if ((ch === "x" || ch === "X") && sql[i + 1] === "'") {
      refuse("a blob literal");
    } else if (ch === "?" || ch === ":" || ch === "@" || ch === "$") {
      refuse("a bound parameter; write values into the query");
    } else if (isDigit(code) || (ch === "." && isDigit(sql.charCodeAt(i + 1)))) {
      const start = i;
      if (ch === "0" && (sql[i + 1] === "x" || sql[i + 1] === "X")) {
        i += 2;
        while (i < sql.length && /[0-9a-fA-F]/.test(sql.charAt(i))) i += 1;
      } else {
        while (i < sql.length && isDigit(sql.charCodeAt(i))) i += 1;
        if (sql[i] === ".") {
          i += 1;
          while (i < sql.length && isDigit(sql.charCodeAt(i))) i += 1;
        }
        if (sql[i] === "e" || sql[i] === "E") {
          i += 1;
          if (sql[i] === "+" || sql[i] === "-") i += 1;
          while (i < sql.length && isDigit(sql.charCodeAt(i))) i += 1;
        }
      }
      if (i < sql.length && isWordPart(sql.charCodeAt(i))) refuse("a malformed number");
      tokens.push({ kind: "number", text: sql.slice(start, i), at: start });
    } else if (isWordStart(code)) {
      const start = i;
      while (i < sql.length && isWordPart(sql.charCodeAt(i))) i += 1;
      tokens.push({ kind: "word", text: sql.slice(start, i).toLowerCase(), at: start });
    } else {
      const op = OPERATORS.find((candidate) => sql.startsWith(candidate, i));
      if (!op) refuse("a character SQL does not use here");
      tokens.push({ kind: "op", text: op as string, at: i });
      i += (op as string).length;
    }
  }
  return tokens;
}

const isName = (token: Token | undefined): token is Token => token !== undefined && (token.kind === "word" || token.kind === "quoted");
const isOp = (token: Token | undefined, text: string) => token !== undefined && token.kind === "op" && token.text === text;
const isWord = (token: Token | undefined, text: string) => token !== undefined && token.kind === "word" && token.text === text;

/** Names that reach the engine or its storage, whatever the store's schema. */
const ENGINE_NAMES = new Set(["main", "temp", "temporary"]);
const enginePrefix = (name: string) => name.startsWith("sqlite_") || name.startsWith("pragma_") || name.startsWith("_cf_");

/** The index of the `)` that closes the `(` at `open`. */
function closing(tokens: Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    if (isOp(tokens[i], "(")) depth += 1;
    else if (isOp(tokens[i], ")")) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return refuse("unbalanced parentheses");
}

export interface CheckedQuery {
  /** The statement as sent, without its trailing `;`. */
  sql: string;
  /** The views it names. */
  views: ViewName[];
  /** CTE names it declares at its top. */
  ctes: string[];
}

/** A CTE declared at the top: its name and the tokens of its body. */
interface Cte {
  name: string;
  /** The token index of its name. */
  at: number;
  open: number;
  close: number;
}

/** The CTEs at the top of `body`, and the index of the SELECT they lead to. */
function header(body: Token[]): { ctes: Cte[]; start: number } {
  const ctes: Cte[] = [];
  if (!isWord(body[0], "with")) return { ctes, start: 0 };
  let i = 1;
  if (isWord(body[i], "recursive")) refuse("query: a recursive WITH");
  for (;;) {
    const name = body[i];
    if (!isName(name)) refuse("query: WITH needs a name for each table");
    const nameAt = i;
    i += 1;
    if (isOp(body[i], "(")) i = closing(body, i) + 1;
    if (!isWord(body[i], "as")) refuse("query: WITH name AS (SELECT ...)");
    i += 1;
    if (isWord(body[i], "not")) i += 1;
    if (isWord(body[i], "materialized")) i += 1;
    if (!isOp(body[i], "(")) refuse("query: WITH name AS (SELECT ...)");
    if (!isWord(body[i + 1], "select") && !isWord(body[i + 1], "values")) refuse("query: WITH name AS (SELECT ...)");
    const close = closing(body, i);
    if (ctes.some((cte) => cte.name === name.text)) refuse("query: each WITH name once");
    ctes.push({ name: name.text, at: nameAt, open: i, close });
    i = close + 1;
    if (!isOp(body[i], ",")) break;
    i += 1;
  }
  return { ctes, start: i };
}

/**
 * Check one statement. `storeNames` are the lower-cased names in the store's
 * `sqlite_master` (tables, indexes, triggers): none may appear as a name,
 * unless it is also a view's column. Without them (the Worker's early check)
 * only the shape is checked; the store checks again with them.
 */
export function checkSelect(raw: unknown, storeNames: ReadonlySet<string> = new Set()): CheckedQuery {
  if (typeof raw !== "string" || raw.trim() === "") return refuse("query: one SELECT statement");
  if (raw.length > QUERY_LIMITS.maxChars) return refuse(`query: at most ${QUERY_LIMITS.maxChars} characters`);
  const tokens = tokenize(raw);
  // One statement: a single `;` may end it and nothing may follow.
  const semicolon = tokens.findIndex((token) => isOp(token, ";"));
  if (semicolon !== -1 && semicolon !== tokens.length - 1) refuse("query: exactly one statement");
  const body = semicolon === -1 ? tokens : tokens.slice(0, -1);
  if (body.length === 0) refuse("query: one SELECT statement");
  const sql = raw.slice(0, semicolon === -1 ? raw.length : (tokens[semicolon]?.at ?? raw.length)).trim();

  const { ctes, start } = header(body);
  if (!isWord(body[start], "select") && !isWord(body[start], "values")) refuse("query: one SELECT statement");
  const cteNames = ctes.map((cte) => cte.name);
  const viewsOnly = `query: only the views ${VIEW_NAMES.join(", ")} may be read`;

  for (const [index, token] of body.entries()) {
    if (isWord(token, "with") && index !== 0) refuse("query: WITH only at the start");
    if (isWord(token, "recursive")) refuse("query: a recursive WITH");
    if (isWord(token, "indexed")) refuse("query: INDEXED BY is not allowed");
    if (isWord(token, "returning")) refuse("query: RETURNING is not allowed");
    if (!isName(token)) continue;
    if (ENGINE_NAMES.has(token.text)) refuse("query: a schema name; name the views directly");
    if (enginePrefix(token.text) || (storeNames.has(token.text) && !VIEW_COLUMNS.has(token.text))) refuse(viewsOnly);
    // A call: a name followed by `(`, other than a CTE's own column list.
    if (isOp(body[index + 1], "(")) {
      const declaring = ctes.some((cte) => cte.at === index);
      if (!declaring && !(token.kind === "word" && SYNTAX_BEFORE_PAREN.has(token.text)) && !FUNCTIONS.has(token.text)) {
        refuse("query: a function outside the allowed list");
      }
    }
  }

  // Every relation in every FROM and JOIN must be a view, an earlier CTE (a
  // CTE that names itself or a later one would recurse), a subquery, or
  // json_each / json_tree.
  let relations = 0;
  const views = new Set<ViewName>();
  const expectRelation = (at: number): "subquery" | "list" | "name" => {
    const next = body[at];
    if (isOp(next, "(")) {
      const inner = body[at + 1];
      return isWord(inner, "select") || isWord(inner, "values") || isWord(inner, "with") ? "subquery" : "list";
    }
    // `((SELECT ...))`: a subquery one parenthesis deeper; its own FROM is checked.
    if (isWord(next, "select") || isWord(next, "values")) return "subquery";
    if (!isName(next)) return refuse("query: FROM and JOIN take a view name");
    relations += 1;
    if (isOp(body[at + 1], ".")) refuse("query: a schema name; name the views directly");
    if (isOp(body[at + 1], "(")) {
      if (!TABLE_FUNCTIONS.has(next.text)) refuse("query: only json_each and json_tree may stand for a table");
      return "name";
    }
    const inside = ctes.findIndex((cte) => at > cte.open && at < cte.close);
    const named = cteNames.indexOf(next.text);
    if (named !== -1) {
      if (inside !== -1 && named >= inside) refuse("query: a WITH table may only read the ones before it");
      return "name";
    }
    if (!(VIEW_NAMES as string[]).includes(next.text)) refuse(viewsOnly);
    views.add(next.text as ViewName);
    return "name";
  };
  // Whether `body[index]` really starts a clause that ends the current FROM,
  // rather than an alias (like `FROM v_people AS window, ...` or `FROM v_people window, ...`)
  // or a column name in an ON expression (like `ON window = 1`).
  const endsFrom = (index: number): boolean => {
    const token = body[index];
    if (!token || token.kind !== "word") return false;
    const prev = body[index - 1];
    if (isOp(prev, ".") || isWord(prev, "as")) return false;
    if (STRICT_FROM_ENDS.has(token.text)) return true;
    if (BY_FROM_ENDS.has(token.text)) return isWord(body[index + 1], "by");
    if (token.text === "window") return isName(body[index + 1]) && isWord(body[index + 2], "as") && isOp(body[index + 3], "(");
    return false;
  };
  const inFrom: boolean[] = [false];
  let depth = 0;
  // Set when the `(` at the next token opens a parenthesized table list.
  let listOpens = false;
  for (const [index, token] of body.entries()) {
    if (isOp(token, "(")) {
      depth += 1;
      inFrom[depth] = listOpens;
      if (listOpens && expectRelation(index + 1) === "list") listOpens = true;
      else listOpens = false;
      continue;
    }
    listOpens = false;
    if (isOp(token, ")")) {
      inFrom[depth] = false;
      depth -= 1;
      if (depth < 0) refuse("unbalanced parentheses");
      continue;
    }
    const opensRelation = isWord(token, "from") || isWord(token, "join") || (isOp(token, ",") && inFrom[depth]);
    if (opensRelation) {
      if (isWord(token, "from")) inFrom[depth] = true;
      listOpens = expectRelation(index + 1) === "list";
    } else if (endsFrom(index)) {
      inFrom[depth] = false;
    }
  }
  if (depth !== 0) refuse("unbalanced parentheses");
  if (relations > QUERY_LIMITS.maxRelations) refuse(`query: at most ${QUERY_LIMITS.maxRelations} tables`);
  return { sql, views: [...views], ctes: cteNames };
}

/** One person in the caller's view of the directory. */
export interface DirectoryPerson {
  person_id: string;
  name: string | null;
  email: string | null;
  team_ids: string[];
  team_names: string[];
}

/** What the views are built from: who the caller may name, and whose seats they may read. */
export interface ViewScope {
  /** People whose rows may be read; null is everyone. */
  people: string[] | null;
  selfId: string;
  /** Whether the whole seat ledger may be read (org owners and admins). */
  allSeats: boolean;
  directory: DirectoryPerson[];
}

const IN_SCOPE = "(?1 IS NULL OR person_id IN (SELECT value FROM json_each(?1)))";

/**
 * The views as CTEs over the store's tables, in the order SQLite reads them.
 * Bound: ?1 the people list (JSON or NULL), ?2 the directory (JSON), ?3 the
 * caller, ?4 whether every seat may be read.
 */
export const VIEW_SQL: Record<ViewName, string> = {
  v_rollup_daily: `SELECT day, person_id, NULLIF(harness, '') AS harness, NULLIF(model, '') AS model, NULLIF(repo, '') AS repo,
      NULLIF(billing_mode, '') AS billing_mode, sessions, turns, uncached_input, cache_read, cache_write, output, reasoning,
      CASE WHEN COALESCE(uncached_input, cache_read, cache_write, output, reasoning) IS NOT NULL
        THEN COALESCE(uncached_input, 0) + COALESCE(cache_read, 0) + COALESCE(cache_write, 0) + COALESCE(output, 0) + COALESCE(reasoning, 0)
      END AS tokens,
      CASE WHEN billing_mode = 'api_key' THEN COALESCE(reported_microusd, estimated_microusd) END AS billed_microusd,
      CASE WHEN billing_mode = 'subscription' THEN COALESCE(estimated_microusd, reported_microusd) END AS api_equivalent_microusd,
      reported_microusd, estimated_microusd, cost_microusd, unpriced_turns, active_minutes, outside_turns, outside_microusd
    FROM rollup_daily WHERE ${IN_SCOPE}`,
  v_sessions: `SELECT person_id, session_id, harness, repo, COALESCE(started_at, first_at) AS started_at, ended_at, turns,
      tokens_total, estimated_microusd, tool_calls, tool_failures, denials, outside
    FROM sessions WHERE ${IN_SCOPE}`,
  v_tools: `SELECT day, person_id, NULLIF(harness, '') AS harness, NULLIF(kind, '') AS kind, NULLIF(server, '') AS server,
      NULLIF(name, '') AS tool, calls, failures, duration_ms, timed
    FROM rollup_tool_daily WHERE ${IN_SCOPE}`,
  v_quota: `SELECT q.day, q.person_id, NULLIF(q.harness, '') AS harness, q."window" AS quota_window, q.readings, q.peak AS peak_percent,
      CASE WHEN q."window" = '5h'
        THEN (SELECT COUNT(*) FROM quota_cap_hits h WHERE h.person_id = q.person_id AND h.harness = q.harness AND h.day = q.day)
        ELSE 0
      END AS five_hour_caps
    FROM rollup_quota_daily q WHERE (?1 IS NULL OR q.person_id IN (SELECT value FROM json_each(?1)))`,
  v_seats: `SELECT seat_id, person_id, harness, plan, plan_label, monthly_microusd, billing_source, started_on, ended_on
    FROM seats WHERE ${IN_SCOPE} AND (?4 = 1 OR person_id = ?3)`,
  v_people: `SELECT json_extract(value, '$.person_id') AS person_id, json_extract(value, '$.name') AS name,
      json_extract(value, '$.email') AS email, json_extract(value, '$.team_ids') AS team_ids,
      json_extract(value, '$.team_names') AS team_names
    FROM json_each(?2)`,
};

/**
 * The statement the store runs: the views, optionally an inner `WITH` that
 * shadows every raw table from `sqlite_master` with an empty relation (engine-level
 * isolation after the views bind), then the caller's query capped at one row past the limit.
 */
export function wrappedQuery(query: CheckedQuery, shadowTables: readonly string[] = []): string {
  const views = VIEW_NAMES.map((name) => `${name} AS (${VIEW_SQL[name]})`).join(",\n");
  const shadows = [...new Set(shadowTables)]
    .filter((name) => !(VIEW_NAMES as readonly string[]).includes(name))
    .map((name) => `"${name.replaceAll('"', '""')}" AS (SELECT NULL WHERE 0)`)
    .join(",\n");
  const inner = shadows ? `WITH ${shadows}\nSELECT * FROM (\n${query.sql}\n)` : query.sql;
  return `WITH ${views}\nSELECT * FROM (\n${inner}\n) LIMIT ${QUERY_LIMITS.rows + 1}`;
}

/** The bindings for {@link wrappedQuery}. */
export function bindings(scope: ViewScope): [string | null, string, string, number] {
  return [scope.people === null ? null : JSON.stringify(scope.people), JSON.stringify(scope.directory), scope.selfId, scope.allSeats ? 1 : 0];
}

/** A value a view's column can hold. */
export type QueryCell = string | number | null;

export interface QueryAnswer {
  columns: string[];
  rows: QueryCell[][];
  row_count: number;
  truncated: boolean;
}

/** Why the store did not answer: the statement was refused, or SQLite could not run it. */
export interface QueryProblem {
  problem: "query_refused" | "query_failed";
  detail: string;
}

/** A cell as JSON can carry it. Non-finite numbers normalize to null. */
export function queryCell(value: unknown): QueryCell {
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

/** Approximate JSON byte weight of one cell, for bounding query memory. */
export function queryCellBytes(cell: QueryCell): number {
  if (typeof cell === "string") return cell.length + 3;
  if (typeof cell === "number") return 16;
  return 5;
}
