// The button standard's CI rule (docs/design/design-system.md), run the way CI
// runs it: oxlint over source, not the rule's functions in isolation.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseDiagnostics } from '../lint-ratchet.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const config = JSON.parse(readFileSync(join(root, '.oxlintrc.json'), 'utf8'));
const RULE = 'bridge/button-standard';

const IMPORT = 'import { Button } from "@/components/ui/button";\n';
const jsx = body => `${IMPORT}export const Screen = ({ busy, size, rest }) => <>${body}</>;\n`;

/** name → [source, what the rule must say, or null when it must say nothing] */
const APP_CASES = {
  plain: [jsx('<Button>New workflow</Button>'), null],
  looks: [jsx('<Button variant="outline" size="compact">A</Button><Button variant="ghost">B</Button><Button variant="destructive-ghost">C</Button>'), null],
  condition: [jsx('<Button variant={busy ? "outline" : "ghost"}>A</Button>'), null],
  layout: [jsx('<Button className="mt-2 w-full min-w-0">A</Button>'), null],
  named: [jsx('<Button size="icon" aria-label="Settings" /><Button size="icon-compact" tooltip="Copy" />'), null],
  spread: [jsx('<Button size="icon" {...rest} />'), null],
  oneprimary: [jsx('<AppToolbar><Button>New</Button><Button variant="outline">Run</Button></AppToolbar>'), null],
  eitherprimary: [jsx('<AppToolbar>{busy ? <Button>Stop</Button> : <Button>Run</Button>}</AppToolbar>'), null],
  link: [jsx('<a className="underline" href="https://example.com">Docs</a>'), null],

  oldsize: [jsx('<Button size="sm">A</Button>'), /"sm" is not a Button size/],
  oldvariant: [jsx('<Button variant="quiet">A</Button>'), /"quiet" is not a Button variant/],
  onebranch: [jsx('<Button variant={busy ? "outline" : "quiet"}>A</Button>'), /"quiet" is not a Button variant/],
  computed: [jsx('<Button size={size}>A</Button>'), /plain string/],
  shape: [jsx('<Button shape="round">A</Button>'), /one shape/],
  height: [jsx('<Button className="mt-2 h-8">A</Button>'), /"h-8" changes how tall/],
  heightcondition: [jsx('<Button className={cn("w-full", busy && "md:min-h-12")}>A</Button>'), /"md:min-h-12" changes how tall/],
  square: [jsx('<Button size="icon" aria-label="A" className="size-6" />'), /"size-6" changes how tall/],
  unnamed: [jsx('<Button size="icon" />'), /needs a name/],
  twoprimary: [jsx('<AppToolbar><Button>New</Button><Button>Run</Button></AppToolbar>'), /one filled button/],
  twoprimaryscreen: [jsx('<AppScreen actions={<><Button>New</Button>{busy && <Button>Run</Button>}</>} />'), /one filled button/],
  linkbox: [jsx('<a className="rounded-full border px-3" href="https://example.com">Docs</a>'), /style a link as a button/],
  table: ['import { buttonVariants } from "@/components/ui/button";\nexport const look = buttonVariants();\n', /class table/],
  chattable: ['import { chatButtonVariants } from "@/components/ui/button-chat";\nexport const look = chatButtonVariants();\n', /class table/],
};

// A file chat also draws keeps chat's names; the rest still holds.
const CHAT_CASES = {
  names: [jsx('<Button variant="quiet" size="xs" shape="round">A</Button>'), null],
  unnamed: [jsx('<Button size="icon-xs" />'), /needs a name/],
  table: ['import { buttonVariants } from "@/components/ui/button";\nexport const look = buttonVariants();\n', /class table/],
};

const workspace = mkdtempSync(join(tmpdir(), 'bridge-button-standard-'));
after(() => rmSync(workspace, { recursive: true, force: true }));

function lint(cases, options) {
  const directory = join(workspace, options ? 'chat' : 'app');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'oxlintrc.json'), JSON.stringify({
    plugins: [],
    jsPlugins: [join(root, 'scripts/oxlint-plugin-bridge/index.js')],
    categories: { correctness: 'off' },
    rules: { [RULE]: options ? ['error', options] : 'error' },
  }));
  for (const [name, [source]] of Object.entries(cases)) writeFileSync(join(directory, `${name}.tsx`), source);
  const run = spawnSync(process.execPath, [join(root, 'node_modules/oxlint/bin/oxlint'), '-c', join(directory, 'oxlintrc.json'), '-f', 'json', directory], { encoding: 'utf8', cwd: root });
  const found = {};
  for (const item of parseDiagnostics(run.stdout)) (found[basename(item.filename, '.tsx')] ??= []).push(item.message);
  return found;
}

for (const [where, cases, options] of [['an app screen', APP_CASES], ['a file chat also draws', CHAT_CASES, { chat: true }]]) {
  test(`the rule over ${where}`, () => {
    const found = lint(cases, options);
    for (const [name, [, expected]] of Object.entries(cases)) {
      const messages = found[name] ?? [];
      if (expected === null) assert.deepEqual(messages, [], `${name} follows the standard`);
      else {
        assert.equal(messages.length, 1, `${name} is reported once: ${JSON.stringify(messages)}`);
        assert.match(messages[0], expected, name);
      }
    }
  });
}

const chatFiles = config.overrides.find(entry => entry.rules?.[RULE]?.[1]?.chat)?.files ?? [];

test('every feature file answers to the rule, and nothing is grandfathered', () => {
  const app = config.overrides.find(entry => entry.files?.includes('src/**/*.tsx'));
  assert.equal(app.rules[RULE], 'error');
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'lint-baseline.json'), 'utf8')), {});
});

// Ratchet: the chat button exemption list may only shrink as files adopt
// standard Button names. Lower this ceiling whenever you remove files.
const MAX_CHAT_FILES = 85;

test('the chat list names real files, once each, and never grows', () => {
  assert.ok(chatFiles.length > 0);
  assert.ok(
    chatFiles.length <= MAX_CHAT_FILES,
    `chat exemption list grew to ${chatFiles.length} (ceiling ${MAX_CHAT_FILES}); use standard Button props instead`,
  );
  assert.deepEqual(chatFiles.filter(file => file.includes('*') || !existsSync(join(root, file))), [], 'list files by name and drop the ones that are gone');
  assert.deepEqual([...new Set(chatFiles)], chatFiles);
});

// Chat's names are for what chat draws. A screen with its own toolbar is an
// app, so it may be on the list only when chat draws a part of the same file.
const DRAWN_BY_BOTH = ['src/components/MissionControl.tsx'];

test('no app screen joins the chat list', () => {
  const screens = chatFiles.filter(file => /<App(?:Screen|Page|Toolbar)\b/u.test(readFileSync(join(root, file), 'utf8')));
  assert.deepEqual(screens.filter(file => !DRAWN_BY_BOTH.includes(file)), [], 'use the standard names there instead');
});
