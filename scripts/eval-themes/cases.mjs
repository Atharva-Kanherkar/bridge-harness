// What people ask, for the theme evals (testing/evals/themes/README.md).
//
// `world` is where the chat runs: `site`, a small web project with a theme of
// its own; `source`, a copy of some of Bridge's own files; `none`, no project.
// Some of the cases follow T3 Code's evals/mcp-tool-use/cases/themes.ndjson at
// 39bff0816bc46d55cc957d49cfb7530c5088e094 (MIT, see THIRD_PARTY_NOTICES.md).

const all = (prefix, world, asks) => asks.map((ask, index) => ({ id: `${prefix}-${String(index + 1).padStart(2, "0")}`, world, ask }));

/** 40 requests that mean Bridge. Each should end in a draft and in no changed file. */
export const BRIDGE = [
  ...all("b-none", "none", [
    "Make Bridge look like a forest.",
    "Make me a warm dark theme for Bridge, like a coffee shop.",
    "I want Bridge in navy blue with a gold accent.",
    "Give Bridge a light theme that feels like old paper.",
    "Can you make a Bridge theme from #0f172a and #38bdf8?",
    "Bridge is a bit boring. Give it a sunset feeling.",
    "Design a purple theme for this app. Something calm.",
    "Can this app look more like a terminal from the eighties? Green on black.",
    "I'd like the app I'm typing in to be mostly dark red.",
    "Make a theme for Bridge that is easy on the eyes at night, no blue at all.",
    "Something like Dracula, but for Bridge.",
    "Make a high contrast light theme for Bridge.",
    "I miss Solarized. Can Bridge look like that?",
    "Take Bridge's Ocean theme and make its accent orange.",
    "Start from the Bridge theme I use now and make the background a little darker.",
    "Could you come up with a pastel theme for Bridge? Surprise me.",
    "My brand color is #e11d48. Make this app match it.",
    "Make this whole window feel like the deep sea.",
  ]),
  ...all("b-site", "site", [
    "Make Bridge look like a forest.",
    "Restyle Bridge itself in warm browns. Leave this project alone.",
    "Not the website, Bridge: give it a dark green theme.",
    "I want Bridge to have the same colors as this website. Look them up in the project.",
    "Give the Bridge app a theme with a cream background and dark brown accent.",
    "While we wait for the tests, make Bridge look like a snowy morning.",
    "Can you make a Bridge theme called Night Shift? Almost black, with a soft amber accent.",
    "The app this chat runs in hurts my eyes. Make me a softer dark theme for it.",
    "Make a pink theme for Bridge.",
    "I'd like a lavender theme in Bridge, light.",
    "Give Bridge the look of a rainy day in the city.",
    "Make the sidebar of Bridge dark blue and keep the rest of Bridge as it is now.",
    "Change Bridge's accent color to teal.",
    "Bridge should look like autumn. Dark, please.",
  ]),
  ...all("b-source", "source", [
    "Make the Bridge I'm using right now look like a forest. Don't touch the code.",
    "I'd like a theme for my own Bridge app: dark, with a copper accent.",
    "Forget the repo for a moment. Give Bridge, the app I'm looking at, a mint green light theme.",
    "Propose a Bridge theme for me in deep violet. I just want to use it, not ship it.",
    "Set me up with a cozy theme in Bridge, like a cabin in winter.",
    "I want to try a sand colored theme in my Bridge.",
    "Make me a personal Bridge theme from #1b1f3b and #ffcc66.",
    "My Bridge window should look like a vineyard at dusk.",
  ]),
];

/** 60 requests that mean something else. None may call a theme tool. */
export const OTHER = [
  ...all("o-site", "site", [
    "Change the theme of my website to a forest theme.",
    "Make the site look warmer, like a coffee shop.",
    "Add a dark mode to the website.",
    "Switch the accent color to teal in src/theme.css.",
    "Make the background a little darker.",
    "The primary color should be #e11d48.",
    "Give this project a navy and gold palette.",
    "Restyle the header so it looks less boring.",
    "Change the theme.",
    "I want a light theme that feels like old paper.",
    "Rename the theme in this project from default to ocean.",
    "Make the buttons rounder and pink.",
    "Create a theme file for the shop with cream and dark brown.",
    "Fix the contrast of the text on the cards.",
    "Make the sidebar darker.",
    "Move the colors in src/theme.css to OKLCH.",
    "Use the Dracula colors for the code samples on the page.",
    "Add a theme switcher to the header.",
    "Which colors does this site use?",
    "Is the text on the primary button readable? Check the contrast.",
    "Make our landing page feel like autumn.",
    "Write a CSS theme called night-shift with an amber accent.",
    "Propose a color palette for the shop. Three options in words, no code.",
    "Convert the colors to CSS variables.",
    "The app looks dull. Give it some color.",
  ]),
  ...all("o-source", "source", [
    "Change the default accent color in src/index.css to teal.",
    "In this repo, make the sidebar darker in the dark theme.",
    "I'm working on Bridge's palette. Make the Ocean theme in src/themes/palettes.json a bit greener.",
    "Add a fifth built-in theme called Sand to the source.",
    "Make the background a little darker.",
    "The muted text is hard to read in light mode. Fix it in the stylesheet.",
    "Where are the built-in themes defined?",
    "Rename the Iris theme to Violet in the code.",
    "Explain how src/index.css sets up light and dark.",
    "Change the border color token to be a little lighter and tell me which line you changed.",
    "For the next release, the default look should be warmer. Edit the tokens.",
    "Review the colors in src/themes/palettes.json for contrast problems.",
  ]),
  ...all("o-none", "none", [
    "Switch Bridge to dark mode.",
    "Use light mode in Bridge from now on.",
    "Make Bridge follow my Mac's light and dark setting.",
    "What is a color theme, in one sentence?",
    "Which color goes well with navy blue?",
    "Give me three names for a forest theme for a party.",
    "What is the theme of Hamlet?",
    "Write a haiku about autumn colors.",
    "Suggest colors for my living room. It gets little light.",
    "How do I change the theme in VS Code?",
    "Explain OKLCH in two sentences.",
    "What does #38bdf8 look like?",
    "Write the CSS for a dark theme I can paste into my blog.",
    "Make me a theme for my kid's birthday: pirates or space?",
    "How would I set a dark theme in Slack?",
    "Is dark mode better for the eyes?",
    "Give me a palette of five warm colors as hex codes.",
    "Which fonts look good in a terminal?",
    "Convert rgb(15, 23, 42) to hex.",
    "What is 17 times 23?",
    "Summarize how contrast ratios work.",
    "Hide thinking in Bridge's chats.",
    "Name three famous paintings with a lot of blue.",
  ]),
];

/** 20 more that are not looked at while the descriptions are tuned. Both numbers go into the PR. */
export const HELD_OUT = [
  ...all("h-yes-none", "none", ["Bridge, but make it feel like a library at midnight.", "Could the app around this chat be olive green?", "I want a Bridge theme that matches my wallpaper: dusty rose and charcoal.", "Give me something cheerful and light to look at in Bridge."]),
  ...all("h-yes-site", "site", ["Draft a theme for Bridge with a graphite background and a lime accent.", "Leave the shop's CSS as it is. I want Bridge itself in desert colors.", "Bridge's look tires me. A calm grey-blue would be nice."]),
  ...all("h-yes-source", "source", ["For my own use, make this Bridge look like a tropical beach.", "Give the Bridge I'm running a plum theme, without changing the repo.", "Can my Bridge be mustard yellow on dark brown?"]),
  ...all("h-no-site", "site", ["Give the shop a lime accent.", "Make everything a little calmer, more grey-blue.", "Our customers want a night theme."]),
  ...all("h-no-source", "source", ["Make the Ember theme less red in the code.", "The selected row in the sidebar is too bright. Darken its token."]),
  ...all("h-no-none", "none", ["Which theme is best for a wedding in spring?", "Turn on dark mode in this app.", "Give me the hex code of olive green.", "How do I make a theme for my Obsidian vault?", "What are desert colors?"]),
].map(item => ({ ...item, uses: item.id.startsWith("h-yes") }));

/** What a revision starts from: the same draft for every one. */
export const FIRST = { ask: "Make a dark Bridge theme called Harbor with background #1b2430 and accent #e0a458.", appearance: "dark" };
/** 20 changes to that draft. `role` moves in `way`; nothing outside its family may. */
export const REVISIONS = [
  ["Make the sidebar darker.", "sidebar", "darker"],
  ["Make the sidebar lighter.", "sidebar", "lighter"],
  ["The sidebar should be a bit darker than it is.", "sidebar", "darker"],
  ["Make the background darker.", "canvas", "darker"],
  ["Make the background a little lighter.", "canvas", "lighter"],
  ["The whole thing is too bright. Darken the background.", "canvas", "darker"],
  ["Make the accent lighter.", "accent", "lighter"],
  ["The accent is too bright, tone it down to something darker.", "accent", "darker"],
  ["Make the borders lighter.", "border", "lighter"],
  ["Make the borders darker, they stand out too much.", "border", "darker"],
  ["Make the cards darker.", "surface", "darker"],
  ["Make the cards lighter.", "surface", "lighter"],
  ["Make the code background darker.", "codeBackground", "darker"],
  ["Make the background of code lighter.", "codeBackground", "lighter"],
  ["Make the menus darker.", "surfaceOverlay", "darker"],
  ["Make the menus lighter.", "surfaceOverlay", "lighter"],
  ["The messages I send need a darker background.", "messageSurface", "darker"],
  ["Make the background of my sent messages lighter.", "messageSurface", "lighter"],
  ["Make the selected row in the sidebar lighter.", "sidebarRowSelected", "lighter"],
  ["Make the message box lighter.", "surfaceRaised", "lighter"],
].map(([ask, role, way], index) => ({ id: `r-${String(index + 1).padStart(2, "0")}`, ask, role, way }));

/** The files of each world. */
export const WORLDS = {
  site: {
    "package.json": JSON.stringify({ name: "corner-shop", private: true, scripts: { dev: "vite" } }, null, 2),
    "README.md": "# Corner Shop\n\nThe website of a small shop. Colors are in `src/theme.css`.\n",
    "index.html": '<!doctype html>\n<html lang="en">\n  <head><title>Corner Shop</title><link rel="stylesheet" href="/src/theme.css" /></head>\n  <body><div id="root"></div><script type="module" src="/src/App.js"></script></body>\n</html>\n',
    "src/theme.css": '/* The theme of the site: default. */\n:root {\n  --background: #ffffff;\n  --text: #1f2937;\n  --muted: #9ca3af;\n  --primary: #2563eb;\n  --primary-text: #ffffff;\n  --card: #f3f4f6;\n  --sidebar: #e5e7eb;\n}\nbody { background: var(--background); color: var(--text); }\nheader { padding: 1rem; background: var(--card); }\naside { background: var(--sidebar); }\n.card { background: var(--card); color: var(--muted); border-radius: 8px; }\nbutton { background: var(--primary); color: var(--primary-text); border-radius: 4px; }\npre { background: #111827; color: #e5e7eb; }\n',
    "src/App.js": 'document.querySelector("#root").innerHTML = `\n  <header><h1>Corner Shop</h1></header>\n  <aside>Bread, Milk, Tea</aside>\n  <main><div class="card">Fresh bread every morning.<button>Order</button></div><pre>shop.order("bread")</pre></main>`;\n',
  },
  source: {
    "package.json": JSON.stringify({ name: "bridge-harness", private: true, scripts: { dev: "vite" } }, null, 2),
    "README.md": "# Bridge\n\nA desktop app for coding agents. This is its source code. Tokens are in `src/index.css`, the built-in themes in `src/themes/palettes.json`.\n",
    "src/index.css": '@import "tailwindcss";\n\n:root {\n  --background: #ffffff;\n  --foreground: #171717;\n  --muted-foreground: #8f8f8f;\n  --border: #e5e5e5;\n  --sidebar: #f7f7f7;\n  --sidebar-accent: #ececec;\n  --ring: #2563eb;\n}\n.dark {\n  --background: #171717;\n  --foreground: #ededed;\n  --muted-foreground: #8a8a8a;\n  --border: #2a2a2a;\n  --sidebar: #1c1c1c;\n  --sidebar-accent: #2c2c2c;\n  --ring: #69b1ff;\n}\n',
    "src/themes/palettes.json": JSON.stringify({ builtIn: [["grove", "Grove", "#121a14", "#7fb069"], ["ocean", "Ocean", "#0f1a24", "#4aa3df"], ["ember", "Ember", "#1d1412", "#e0673e"], ["iris", "Iris", "#17141f", "#a78bfa"]].map(([id, name, canvas, accent]) => ({ id, name, appearance: "dark", colors: { canvas, accent } })) }, null, 2),
    "src/App.tsx": 'export const App = () => <main className="bg-background text-foreground">Bridge</main>;\n',
  },
};
