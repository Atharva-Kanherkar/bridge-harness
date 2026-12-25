// The button standard's CI rule (docs/design/design-system.md), run the way CI
// runs it: oxlint over source, not the rule's functions in isolation.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const CASES = {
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
};

const workspace = mkdtempSync(join(tmpdir(), 'bridge-button-standard-'));
after(() => rmSync(workspace, { recursive: true, force: true }));

function lint(cases) {
  writeFileSync(join(workspace, 'oxlintrc.json'), JSON.stringify({
    plugins: [],
    jsPlugins: [join(root, 'scripts/oxlint-plugin-bridge/index.js')],
    categories: { correctness: 'off' },
    rules: { [RULE]: 'error' },
  }));
  for (const [name, [source]] of Object.entries(cases)) writeFileSync(join(workspace, `${name}.tsx`), source);
  const run = spawnSync(process.execPath, [join(root, 'node_modules/oxlint/bin/oxlint'), '-c', join(workspace, 'oxlintrc.json'), '-f', 'json', workspace], { encoding: 'utf8', cwd: root });
  const found = {};
  for (const item of parseDiagnostics(run.stdout)) (found[basename(item.filename, '.tsx')] ??= []).push(item.message);
  return found;
}

test('the rule over a screen', () => {
  const found = lint(CASES);
  for (const [name, [, expected]] of Object.entries(CASES)) {
    const messages = found[name] ?? [];
    if (expected === null) assert.deepEqual(messages, [], `${name} follows the standard`);
    else {
      assert.equal(messages.length, 1, `${name} is reported once: ${JSON.stringify(messages)}`);
      assert.match(messages[0], expected, name);
    }
  }
});

test('every feature file answers to the rule, and nothing is grandfathered', () => {
  const answers = config.overrides.filter(entry => entry.rules?.[RULE]);
  assert.deepEqual(answers.map(entry => [entry.files, entry.rules[RULE]]), [[['src/**/*.tsx'], 'error'], [['cloud/admin/src/**/*.tsx'], 'error']]);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'lint-baseline.json'), 'utf8')), {});
});
