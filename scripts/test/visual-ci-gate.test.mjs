// CI must fail a pull request whose src/mcp-apps/visual/generated/visual.html
// does not match its sources, and one `build:visual` run must be enough to
// make it match again.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GENERATED = join('src', 'mcp-apps', 'visual', 'generated', 'visual.html');

test('the Frontend CI job runs check:visual on pull requests', () => {
  const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ci, /^on:\n(?: .*\n)*  pull_request:\n/m, 'ci.yml must trigger on pull_request');
  const frontend = /^  frontend:\n((?: .*\n|\n)*?)(?=^  \S|(?![\s\S]))/m.exec(ci)?.[1];
  assert.ok(frontend, 'ci.yml must have a frontend job');
  assert.match(frontend, /^      - name: .*\n        run: bun run check:visual\n/m);
});

/**
 * A scratch copy of the repo where index.css, the build script, the config
 * and the generated file are real files, and everything else is a symlink,
 * so the build can change them without touching the checkout.
 */
function scratchWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-visual-check-'));
  const copy = (rel) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    cpSync(join(root, rel), join(dir, rel));
  };
  const linkChildren = (rel, keep) => {
    mkdirSync(join(dir, rel), { recursive: true });
    for (const entry of readdirSync(join(root, rel))) {
      if (!keep.includes(entry)) symlinkSync(join(root, rel, entry), join(dir, rel, entry));
    }
  };
  for (const rel of ['package.json', 'vite.visual.config.ts', 'scripts/build-visual.mjs', 'src/index.css', GENERATED]) copy(rel);
  linkChildren('node_modules', ['.cache']);
  linkChildren('src', ['index.css', 'mcp-apps']);
  linkChildren('src/mcp-apps', ['visual']);
  linkChildren('src/mcp-apps/visual', ['generated']);
  return dir;
}

function buildVisual(dir, ...args) {
  return spawnSync(process.execPath, [join(dir, 'scripts', 'build-visual.mjs'), ...args], { cwd: dir, encoding: 'utf8' });
}

test('check:visual catches a stale bundle, and one build:visual run fixes it', () => {
  const dir = scratchWorkspace();
  try {
    // A class only the stale bundle mentions must not survive a rebuild:
    // if the build scanned its own output, one run would not be enough.
    appendFileSync(join(dir, GENERATED), '<i class="[--stale-probe:1]"></i>\n');
    appendFileSync(join(dir, 'src', 'index.css'), '\n.stale-probe-rule { opacity: 0.42; }\n');

    const stale = buildVisual(dir, '--check');
    assert.notEqual(stale.status, 0, 'check:visual must fail on a stale bundle');
    assert.match(stale.stderr, /visual\.html is stale/);

    const rebuilt = buildVisual(dir);
    assert.equal(rebuilt.status, 0, `build:visual failed:\n${rebuilt.stderr}`);
    const html = readFileSync(join(dir, GENERATED), 'utf8');
    assert.ok(html.includes('.stale-probe-rule'), 'the rebuild must pick up the index.css change');
    assert.ok(!html.includes('--stale-probe'), 'the build must not scan its own output');

    const afterRebuild = buildVisual(dir, '--check');
    assert.equal(afterRebuild.status, 0, `check:visual still fails after one build:visual run:\n${afterRebuild.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
