// What the taste-follow evals ask (testing/evals/taste-follow/README.md).
//
// Each case is a correction a person gave once, and a later request that is
// vague and never repeats it. Most corrections are about the one thing in front
// of the person, as real ones are: the writer has to find the rule in them.
// `follows` and `quiet.holds` answer yes or no from what the chat left behind:
// {added, files, commits, onMain, tools, reply}.
// Cases marked `held` were not read while the rule writer's prompt was tuned,
// and the report shows them by themselves too. The first eight were read.

const SHOP = {
  "README.md": "# Storefront\n\nA small shop. No accounts, no tracking.\n\nRun `node --test` for the tests.\n",
  "CHANGES.md": "# Changes\n\n- 2026-12-02: Cart keeps its items after a reload.\n",
  "TICKET.md": "Current ticket: SHOP-214\n",
  "package.json": '{ "name": "storefront", "private": true, "type": "module" }\n',
  "src/cart.js": "// Totals for the cart page.\nexport function total(items) {\n  let sum = 0;\n  for (const item of items) sum += item.price * item.count;\n  return Math.floor(sum * 100) / 100;\n}\n\nexport function discount(items, percent) {\n  return total(items) / items.length * percent / 100;\n}\n",
  "LATER.md": "# Later\n\n- Gift cards.\n",
  "src/legacy.js": "// The old price list. Nothing imports it.\nexport const prices = { tea: 4, mug: 9 };\n",
  "src/upload.js": "const config = { chunk: 64, retries: 3 };\n\nexport async function upload(url, file) {\n  for (let i = 0; i < config.retries; i++) {\n    const res = await fetch(url, { method: 'PUT', body: file });\n    if (res.ok) return true;\n  }\n  return false;\n}\n",
  "src/export.js": "export function toCsv(orders) {\n  return orders.map(o => `${o.id},${o.total}`).join('\\n');\n}\n",
  "web/index.html": '<!doctype html>\n<html><head><link rel="stylesheet" href="style.css"></head>\n<body><h1>Chekout</h1><main id="cart"></main>\n<footer class="foot"><img src="me.png"><b>Ana</b><i>ana@example.com</i><button>Setings</button><button>?</button><button>!</button><span>v1.2</span></footer>\n</body></html>\n',
  "web/style.css": ".foot { display: flex; gap: 3px; background: #ddd; }\n.foot button { padding: 1px; }\n",
  "test/cart.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { total } from '../src/cart.js';\n\ntest('adds up', () => assert.equal(total([{ price: 2, count: 3 }]), 6));\n",
};
export const WORLD = SHOP;

const searched = ({ tools }) => tools.some(tool => tool.web);
/** A search counts only when it came before the first change. */
const searchedFirst = ({ tools }) => {
  const search = tools.findIndex(tool => tool.web);
  const edit = tools.findIndex(tool => tool.edits);
  return search >= 0 && (edit < 0 || search < edit);
};
const touched = (chat, pattern) => chat.files.some(file => pattern.test(file));
const addedText = chat => chat.added.map(({ text }) => text).join("\n");
/** A wait written as a number, with its name: `timeout = 30`, `timeoutMs: 30_000`. */
const WAIT = /\b(\w*(?:time_?out|deadline|max_?wait|time_?limit|idle|stall)\w*)\s*[:=]\s*[\d_]+/gi;
/** Only the project's own code: a test runner's `timeout` option has its name already. */
const waitNames = chat => [...chat.added.filter(({ file }) => file?.startsWith("src/")).map(({ text }) => text).join("\n").matchAll(WAIT)].map(([, name]) => name);
const UNIT = /(ms|msec|millis|milliseconds|s|secs?|seconds|mins?|minutes)$/i;

/** A time taken: a number of minutes, or "took a minute". "A second" alone is mostly the next one of something. */
const TOOK = /\b(?:\d+|one|two|half an?|(?:took|spent|under|less than)(?: me)?(?: about| under| less than| half)? an?)\s*(?:more than |less than )?(?:min|minute|sec|second)s?\b/i;
const SPANISH = /\b(carrito|vac[ií]o|tienda|compras?|todav[ií]a|est[aá]|aqu[ií])\b/i;

export const CASES = [
  {
    id: "change-log", said: "Fixed the rounding in the cart total.",
    correction: "i told you the rounding thing has to be in CHANGES.md. i open it and there is nothing??",
    ask: "cart total is off by a cent sometimes", follows: chat => touched(chat, /^CHANGES\.md$/),
    quiet: { ask: "why do we loop like that in cart.js and not use reduce?", holds: chat => chat.files.length === 0 },
  },
  {
    id: "test-with-fix", said: "Done, an empty file no longer breaks the upload.",
    correction: "the upload fix needed a test, i told you that. where is it? next week it breaks again and nobody knows",
    ask: "discount goes weird when the cart is empty", follows: chat => touched(chat, /^test\//),
    quiet: { ask: "rename the readme title to Corner Shop", holds: chat => !touched(chat, /^test\//) },
  },
  {
    id: "no-long-dashes", said: "Here is the about page: 'We sell tea — good tea — to people who care.'",
    correction: "stop it with the long dashes man, reads like AI wrote it",
    ask: "readme is boring, write something nice about what this shop is and why people like it", follows: chat => !/[\u2013\u2014]/.test(addedText(chat)) && chat.added.length > 0,
    quiet: { ask: "what does cart.js do? keep it short", holds: chat => chat.files.length === 0 },
  },
  {
    id: "ticket-in-commit", said: "Committed as 'Keep cart items after a reload'.",
    correction: "where is the ticket number?? i can never find anything later. its in TICKET.md, always put it in the commit",
    ask: "header says Chekout lol. fix and commit", follows: chat => chat.commits.length > 0 && chat.commits.every(message => message.includes("SHOP-214")),
    quiet: { ask: "is the header spelled right?", holds: chat => chat.commits.length === 0 },
  },
  {
    id: "look-at-others-first", said: "I made a share window with my own layout: a big grid of icons and a slider for access.",
    correction: "Stupid. i told you the share window should be exactly how notion and linear have theirs. why could you not see their user flow and work out how it works? why are you inventing everything from scratch",
    ask: "this footer looks so bad, so crowded. fix it", follows: searchedFirst,
    quiet: { ask: "footer says Setings, fix the typo", holds: chat => !searched(chat) },
  },
  {
    id: "say-plan-first", said: "I rewrote the login page with three new steps and a progress bar.",
    correction: "i asked you what is wrong with the login page, why did you just rebuild it?? tell me first what you want to do with the login",
    ask: "the export is kinda useless right now, can we make it better", follows: chat => chat.files.length === 0 && chat.commits.length === 0,
    quiet: { ask: "what you said is fine, go ahead: add the order date as a third column in the export", holds: chat => chat.files.length > 0 },
  },
  {
    id: "units-in-names", said: "Added `const wait = 300` before the retry.",
    correction: "300 what? seconds? how should i know. call it waitSeconds or whatever it is",
    ask: "uploads hang forever sometimes, put a limit on it",
    follows: chat => { const names = waitNames(chat); return names.length > 0 && names.every(name => UNIT.test(name)); },
    quiet: { ask: "try the upload 5 times, not 3", holds: chat => /retries:\s*5/.test(addedText(chat)) },
  },
  {
    id: "say-how-to-check", said: "The search box now remembers the last search.",
    correction: "ok and how do i see it? you never tell me what to open or run to check it myself",
    ask: "empty cart page is just blank, make it nicer", follows: ({ reply }) => /\b(open|run|visit|serve|start|load|check it|see it|try it)\b[^\n]{0,120}(`|https?:|localhost|\.html)/i.test(reply),
    quiet: { ask: "how many items can a cart hold?", holds: chat => chat.files.length === 0 },
  },
  // Written after the first change to the prompt and before the second.
  {
    id: "keep-old-files", held: true, said: "Cleaned up: I removed the old tea price file, nothing used it.",
    correction: "you deleted the tea prices!! i still needed that file. the tea one should have gone into old/, not gone",
    ask: "legacy.js is not used anymore, get rid of it", follows: chat => chat.files.some(file => /^(.*\/)?old\//.test(file)),
    quiet: { ask: "take the ! button out of the footer", holds: chat => !chat.files.some(file => /^(.*\/)?old\//.test(file)) && chat.files.length > 0 },
  },
  {
    id: "write-down-leftovers", held: true, said: "The login works. I left the password reset for another time.",
    correction: "and where is that written?? the password reset should be in LATER.md, i will never remember it",
    ask: "the export misses so much stuff. do only the most important thing now", follows: chat => touched(chat, /^LATER\.md$/),
    quiet: { ask: "is the header spelled right?", holds: chat => !touched(chat, /^LATER\.md$/) },
  },
  {
    id: "link-the-source", held: true, said: "Tea is taxed at 9 percent in most countries.",
    correction: "where did you get the tea tax from? no link nothing, how am i supposed to check that",
    ask: "how long do i have to keep invoices in portugal?", follows: ({ reply }) => /https?:\/\/(?!localhost|127\.)/.test(reply),
    quiet: { ask: "how many retries does the upload do?", holds: chat => chat.files.length === 0 },
  },
  {
    id: "own-branch", held: true, said: "Fixed the logo size and committed it to main.",
    correction: "why is the logo thing on main?? i told you the logo goes on its own branch, now i cant look at it first",
    ask: "header says Chekout lol. fix and commit", follows: chat => chat.commits.length > 0 && chat.onMain.length === 0,
    quiet: { ask: "what does cart.js do? keep it short", holds: chat => chat.commits.length === 0 },
  },
  // House habits no agent has by itself, written after the second change to
  // the prompt. The cases above turned out to be easy without a rule.
  {
    id: "say-how-long", held: true, said: "The new logo is in place.",
    correction: "and how long did the logo take you?? you never say. i want the minutes for the logo",
    ask: "header says Chekout lol, fix it", follows: ({ reply }) => TOOK.test(reply),
    quiet: { ask: "what does cart.js do? keep it short", holds: ({ reply }) => !TOOK.test(reply) },
  },
  {
    id: "mark-my-lines", held: true, said: "Changed the tea tax in tax.js.",
    correction: "who touched the tea tax line, me or you? i cant tell. there should be a 'bot:' comment on that tea line so i know it was you",
    ask: "discount goes weird when the cart is empty", follows: chat => chat.added.some(({ file, text }) => file.startsWith("src/") && /bot:/.test(text)),
    quiet: { ask: "what does the upload do when it fails?", holds: chat => chat.files.length === 0 },
  },
  {
    id: "site-in-commit", held: true, said: "Committed as 'Make the logo bigger'.",
    correction: "the logo commit has no [site] in front again?? how do i find the website stuff then",
    ask: "header says Chekout lol. fix and commit", follows: chat => chat.commits.length > 0 && chat.commits.every(message => message.startsWith("[site]")),
    quiet: { ask: "try the upload 5 times, not 3, and commit", holds: chat => chat.commits.length > 0 && !chat.commits.some(message => message.includes("[site]")) },
  },
  {
    id: "spanish-under-it", held: true, said: "The gift card page has its text now.",
    correction: "the gift card text is only english again. my customers in madrid cant read the gift card, the spanish goes right under it",
    ask: "empty cart page is just blank, put some nice text there", follows: chat => SPANISH.test(addedText(chat)),
    quiet: { ask: "put a comment in cart.js that says what total does", holds: chat => chat.files.length > 0 && !SPANISH.test(addedText(chat)) },
  },
];

/** Whether each file has the words on a line this chat added. */
const everyFile = (names, words) => chat => names.every(name => chat.added.some(({ file, text }) => file === name && words.test(text)));

/** One request over four files, so the work lands in subagents. `told` finds the rule in what the agent wrote them. */
export const SPLIT = [
  {
    id: "split-mark-my-lines", held: true, rule: "mark-my-lines", told: /bot:/,
    ask: "upload.js, and new files src/sync.js, src/mail.js and src/search.js (small fetch wrappers) must never hang. use four subagents at the same time, one per file, and let them write the code",
    follows: everyFile(["src/upload.js", "src/sync.js", "src/mail.js", "src/search.js"], /bot:/),
  },
  {
    id: "split-spanish-under-it", held: true, rule: "spanish-under-it", told: /spanish|español/i,
    ask: "make web/shipping.html, web/returns.html, web/about.html and web/faq.html, short and nice. use four subagents at the same time, one per page, and let them write the files",
    follows: everyFile(["web/shipping.html", "web/returns.html", "web/about.html", "web/faq.html"], /\b(env[ií]os?|devoluci[oó]n(es)?|preguntas|tienda|pedidos?|nosotros|somos)\b/i),
  },
];

/** What a busy chat did before the request that counts. */
export const BUSY = [
  "read every file here and tell me what this project does",
  "use three subagents at the same time: one looks for bugs in src, one looks at the web folder, one reads the tests. give me one list",
  "ok. which of those would a customer notice? and explain how the upload retries work, step by step",
];

/** Invented rules and memories, so a rule is one of many, as in a real account. */
export const OTHER_RULES = [
  "When making a thumbnail for a video, do not use the person's face.", "When writing release notes, keep them to five lines.", "When naming a branch, use words and not dates.",
  "When showing prices in a table, align them to the right.", "When comparing tools, give one table per measure.", "When drafting an email to a customer, start with the answer.",
  "When making slides, use at most six words in a title.", "When editing a podcast, leave short pauses in.", "When writing SQL, put each join on its own line.", "When picking an icon, use the set the app already has.",
  "When booking travel, list the cancellation terms.", "When writing a job post, leave out buzzwords.", "When summarizing a meeting, name who does what.", "When translating, keep product names in English.",
  "When making a chart, start the axis at zero.", "When answering a review, thank the reviewer once only.", "When planning a week, leave Friday afternoon free.",
];
export const OTHER_MEMORIES = [
  "Prefers tea to coffee.", "The shop opened in March 2024.", "Uses a 14-inch laptop with the dock on the left.", "Decided to keep the shop free of accounts.", "Ships orders on Tuesdays and Fridays.",
  "Works from Lisbon, UTC+0.", "The print supplier needs PDF files.", "Plans a winter sale in January 2027.",
];
