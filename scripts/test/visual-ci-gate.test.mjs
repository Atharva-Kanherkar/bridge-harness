// CI must verify that src/mcp-apps/visual/generated/visual.html matches its
// source inputs on every pull request so a stale bundle cannot land on main.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Strip an inline YAML comment outside single or double quotes. */
function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function unquote(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function indentOf(line) {
  const match = /^ */.exec(line);
  return match ? match[0].length : 0;
}

/** Extract an indented YAML block belonging to `key:` at a fixed indent level. */
function extractBlock(lines, startIndex, keyIndent) {
  const block = [];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const cleaned = stripYamlComment(lines[i]);
    if (cleaned.trim() === '') {
      block.push('');
      continue;
    }
    if (indentOf(cleaned) <= keyIndent) break;
    block.push(lines[i]);
  }
  return block;
}

/** Check if a `defaults:` block sets a non-root `working-directory` or non-failing `shell`. */
function checkDefaultsBlock(blockLines, scope) {
  for (const raw of blockLines) {
    const trimmed = stripYamlComment(raw).trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('working-directory:')) {
      const wd = unquote(trimmed.slice('working-directory:'.length));
      if (wd !== '.' && wd !== './') {
        return `${scope} defaults changes working-directory (${wd})`;
      }
    }
    if (trimmed.startsWith('shell:')) {
      const sh = unquote(trimmed.slice('shell:'.length));
      if (sh !== 'bash' && sh !== 'sh') {
        return `${scope} defaults overrides shell (${sh})`;
      }
    }
  }
  return null;
}

/** Parse a `steps:` block into an array of step key/value maps. */
function parseSteps(stepLines) {
  const steps = [];
  let current = null;
  let itemIndent = null;

  for (let i = 0; i < stepLines.length; i += 1) {
    const raw = stepLines[i];
    const cleaned = stripYamlComment(raw);
    const trimmed = cleaned.trim();
    if (trimmed === '') continue;

    const indent = indentOf(cleaned);
    if (trimmed.startsWith('- ') || trimmed === '-') {
      if (itemIndent === null || indent === itemIndent) {
        itemIndent = indent;
        current = {};
        steps.push(current);
        const rest = trimmed.slice(1).trim();
        if (rest) {
          i = readField(stepLines, i, indent + 2, rest, current);
        }
        continue;
      }
    }

    if (current && itemIndent !== null && indent > itemIndent) {
      i = readField(stepLines, i, indent, trimmed, current);
    }
  }

  return steps;
}

function readField(lines, index, fieldIndent, text, target) {
  const colon = text.indexOf(':');
  if (colon <= 0) return index;
  const key = text.slice(0, colon).trim();
  const rest = text.slice(colon + 1).trim();

  if (rest === '|' || rest === '|-' || rest === '|+' || rest === '>' || rest === '>-' || rest === '>+') {
    const body = [];
    let end = index;
    let bodyIndent = null;
    for (let j = index + 1; j < lines.length; j += 1) {
      const rawLine = lines[j];
      if (rawLine.trim() === '') {
        body.push('');
        end = j;
        continue;
      }
      const lineIndent = indentOf(rawLine);
      if (lineIndent <= fieldIndent) break;
      if (bodyIndent === null) bodyIndent = lineIndent;
      body.push(rawLine.slice(Math.min(bodyIndent, lineIndent)));
      end = j;
    }
    target[key] = body.join('\n').trim();
    return end;
  }

  if (rest === '') {
    const sub = extractBlock(lines, index, fieldIndent);
    target[key] = sub.join('\n').trim();
    return index + sub.length;
  }

  target[key] = unquote(rest);
  return index;
}

/**
 * Validate that a GitHub Actions CI workflow enforces `bun run check:visual`
 * unconditionally on every pull request.
 * Returns `{ ok: true, stepIndex }` or `{ ok: false, reason }`.
 */
export function verifyVisualCiGate(workflowYaml) {
  const lines = workflowYaml.replace(/\r\n/g, '\n').split('\n');

  // 0. Reject workflow-level defaults that redirect working-directory or shell.
  const topDefaultsIdx = lines.findIndex((line) => /^defaults:\s*(#.*)?$/.test(line));
  if (topDefaultsIdx >= 0) {
    const err = checkDefaultsBlock(extractBlock(lines, topDefaultsIdx, 0), 'workflow');
    if (err) return { ok: false, reason: err };
  }

  // 1. Verify top-level `on:` contains an unconditional `pull_request` trigger.
  const onIdx = lines.findIndex((line) => /^on:\s*(#.*)?$/.test(line) || /^on:\s+\[/.test(line) || /^on:\s+\S/.test(line));
  if (onIdx < 0) return { ok: false, reason: 'workflow is missing an `on:` trigger block' };

  const onHeader = stripYamlComment(lines[onIdx]).slice(3).trim();
  let hasPullRequest = false;
  if (onHeader.startsWith('[')) {
    const close = onHeader.lastIndexOf(']');
    if (close < 0) return { ok: false, reason: 'malformed inline `on:` array' };
    const events = onHeader
      .slice(1, close)
      .split(',')
      .map((item) => unquote(item));
    hasPullRequest = events.includes('pull_request');
  } else if (onHeader !== '') {
    hasPullRequest = unquote(onHeader) === 'pull_request';
  } else {
    const onBlock = extractBlock(lines, onIdx, 0);
    let eventIndent = null;
    for (let i = 0; i < onBlock.length; i += 1) {
      const cleaned = stripYamlComment(onBlock[i]);
      const trimmed = cleaned.trim();
      if (!trimmed) continue;
      const ind = indentOf(cleaned);
      if (eventIndent === null) eventIndent = ind;
      if (ind !== eventIndent) continue;

      if (trimmed === 'pull_request:' || trimmed === '- pull_request') {
        hasPullRequest = true;
        if (trimmed === 'pull_request:') {
          const prBlock = extractBlock(onBlock, i, ind);
          for (const prLine of prBlock) {
            const prTrimmed = stripYamlComment(prLine).trim();
            if (prTrimmed !== '') {
              return { ok: false, reason: `pull_request trigger has restriction (${prTrimmed})` };
            }
          }
        }
        break;
      }
      if (trimmed.startsWith('pull_request:')) {
        const val = trimmed.slice('pull_request:'.length).trim();
        if (val === 'null' || val === '{}') {
          hasPullRequest = true;
        } else {
          return { ok: false, reason: `pull_request trigger has inline restriction (${val})` };
        }
        break;
      }
    }
  }
  if (!hasPullRequest) {
    return { ok: false, reason: 'workflow does not trigger on pull_request' };
  }

  // 2. Locate `jobs:` -> `frontend:`.
  const jobsIdx = lines.findIndex((line) => /^jobs:\s*(#.*)?$/.test(line));
  if (jobsIdx < 0) return { ok: false, reason: 'workflow is missing a `jobs:` section' };
  const jobsBlock = extractBlock(lines, jobsIdx, 0);

  let frontendIdx = -1;
  let frontendIndent = -1;
  for (let i = 0; i < jobsBlock.length; i += 1) {
    const cleaned = stripYamlComment(jobsBlock[i]);
    if (/^\s*frontend:\s*$/.test(cleaned)) {
      frontendIdx = i;
      frontendIndent = indentOf(cleaned);
      break;
    }
  }
  if (frontendIdx < 0) return { ok: false, reason: 'workflow is missing the `frontend` job' };

  const frontendBlock = extractBlock(jobsBlock, frontendIdx, frontendIndent);
  let stepsIdx = -1;
  let stepsIndent = -1;
  let jobPropIndent = null;
  for (let i = 0; i < frontendBlock.length; i += 1) {
    const cleaned = stripYamlComment(frontendBlock[i]);
    const trimmed = cleaned.trim();
    if (!trimmed) continue;
    const ind = indentOf(cleaned);
    if (jobPropIndent === null) jobPropIndent = ind;
    if (ind !== jobPropIndent) continue;

    if (trimmed.startsWith('if:')) {
      return { ok: false, reason: `frontend job is conditional (${trimmed})` };
    }
    if (trimmed.startsWith('needs:')) {
      return { ok: false, reason: `frontend job depends on another job (${trimmed})` };
    }
    if (trimmed.startsWith('continue-on-error:') && unquote(trimmed.slice('continue-on-error:'.length)) !== 'false') {
      return { ok: false, reason: `frontend job allows failure (${trimmed})` };
    }
    if (trimmed === 'defaults:') {
      const err = checkDefaultsBlock(extractBlock(frontendBlock, i, ind), 'frontend job');
      if (err) return { ok: false, reason: err };
    }
    if (trimmed === 'steps:') {
      stepsIdx = i;
      stepsIndent = ind;
    }
  }
  if (stepsIdx < 0) return { ok: false, reason: 'frontend job has no `steps:` block' };

  const steps = parseSteps(extractBlock(frontendBlock, stepsIdx, stepsIndent));
  const checkoutIdx = steps.findIndex((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@'));
  const installIdx = steps.findIndex(
    (s) => typeof s.run === 'string' && /(^|\n)\s*bun install --frozen-lockfile(\s|$)/.test(s.run),
  );
  if (checkoutIdx < 0) return { ok: false, reason: 'frontend job has no actions/checkout step' };
  if (installIdx < 0) return { ok: false, reason: 'frontend job has no `bun install --frozen-lockfile` step' };

  const visualIdx = steps.findIndex((s) => isExactVisualCheckRun(s.run));
  if (visualIdx < 0) {
    return { ok: false, reason: 'frontend job does not run `bun run check:visual`' };
  }

  const visualStep = steps[visualIdx];
  if (visualIdx <= checkoutIdx) {
    return { ok: false, reason: 'check:visual runs before actions/checkout' };
  }
  if (visualIdx <= installIdx) {
    return { ok: false, reason: 'check:visual runs before `bun install --frozen-lockfile`' };
  }
  if ('if' in visualStep) {
    return { ok: false, reason: `check:visual step is conditional (if: ${visualStep.if})` };
  }
  if ('continue-on-error' in visualStep && visualStep['continue-on-error'] !== 'false') {
    return { ok: false, reason: `check:visual step sets continue-on-error (${visualStep['continue-on-error']})` };
  }
  if ('working-directory' in visualStep && visualStep['working-directory'] !== '.' && visualStep['working-directory'] !== './') {
    return { ok: false, reason: `check:visual step changes working-directory (${visualStep['working-directory']})` };
  }
  if ('shell' in visualStep && visualStep.shell !== 'bash' && visualStep.shell !== 'sh') {
    return { ok: false, reason: `check:visual step overrides shell (${visualStep.shell})` };
  }

  return { ok: true, stepIndex: visualIdx };
}

function isExactVisualCheckRun(run) {
  if (typeof run !== 'string') return false;
  const cmdLines = run
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  return cmdLines.length === 1 && cmdLines[0] === 'bun run check:visual';
}

/**
 * Build an isolated workspace copy where `src/index.css` and
 * `src/mcp-apps/visual/generated/visual.html` are mutable files and
 * `node_modules/.cache` is private to the temp directory.
 */
export function createIsolatedVisualWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-visual-check-'));
  cpSync(join(root, 'package.json'), join(dir, 'package.json'));
  cpSync(join(root, 'vite.visual.config.ts'), join(dir, 'vite.visual.config.ts'));
  for (const tsConfig of ['tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json']) {
    const srcPath = join(root, tsConfig);
    if (existsSync(srcPath)) symlinkSync(srcPath, join(dir, tsConfig));
  }

  mkdirSync(join(dir, 'scripts'), { recursive: true });
  cpSync(join(root, 'scripts', 'build-visual.mjs'), join(dir, 'scripts', 'build-visual.mjs'));

  // Private node_modules/.cache so parallel tests never race on the repo cache.
  const nm = join(dir, 'node_modules');
  mkdirSync(join(nm, '.cache'), { recursive: true });
  for (const entry of readdirSync(join(root, 'node_modules'))) {
    if (entry === '.cache') continue;
    symlinkSync(join(root, 'node_modules', entry), join(nm, entry));
  }

  // Copy src/index.css and visual.html; symlink everything else under src/.
  const srcDir = join(dir, 'src');
  mkdirSync(srcDir, { recursive: true });
  for (const entry of readdirSync(join(root, 'src'))) {
    if (entry === 'index.css') {
      cpSync(join(root, 'src', 'index.css'), join(srcDir, 'index.css'));
    } else if (entry === 'mcp-apps') {
      const mcpDir = join(srcDir, 'mcp-apps');
      mkdirSync(mcpDir, { recursive: true });
      for (const mcpEntry of readdirSync(join(root, 'src', 'mcp-apps'))) {
        if (mcpEntry === 'visual') {
          const visDir = join(mcpDir, 'visual');
          mkdirSync(visDir, { recursive: true });
          for (const visEntry of readdirSync(join(root, 'src', 'mcp-apps', 'visual'))) {
            if (visEntry === 'generated') {
              const genDir = join(visDir, 'generated');
              mkdirSync(genDir, { recursive: true });
              cpSync(
                join(root, 'src', 'mcp-apps', 'visual', 'generated', 'visual.html'),
                join(genDir, 'visual.html'),
              );
            } else {
              symlinkSync(
                join(root, 'src', 'mcp-apps', 'visual', visEntry),
                join(visDir, visEntry),
              );
            }
          }
        } else {
          symlinkSync(join(root, 'src', 'mcp-apps', mcpEntry), join(mcpDir, mcpEntry));
        }
      }
    } else {
      symlinkSync(join(root, 'src', entry), join(srcDir, entry));
    }
  }

  return dir;
}

test('CI workflow runs bun run check:visual unconditionally on every pull request', () => {
  const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const result = verifyVisualCiGate(ci);
  assert.equal(result.ok, true, result.reason);
});

test('package.json wires check:visual to build-visual.mjs --check', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['check:visual'], 'node scripts/build-visual.mjs --check');
  assert.match(pkg.scripts.test, /\bcheck:visual\b/);
});

test('verifyVisualCiGate rejects weakened or bypassed CI workflow configurations', () => {
  const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const cases = [
    ['step removed', ci.replace(/      - name: Check visual bundle freshness \(check:visual\)\n        run: bun run check:visual\n/, '')],
    ['step commented out', ci.replace('        run: bun run check:visual', '        # run: bun run check:visual')],
    ['continue-on-error added', ci.replace('        run: bun run check:visual', '        continue-on-error: true\n        run: bun run check:visual')],
    ['step gated with if:', ci.replace('        run: bun run check:visual', "        if: github.event_name == 'push'\n        run: bun run check:visual")],
    ['frontend job gated with if:', ci.replace('  frontend:\n    name: Frontend\n', "  frontend:\n    name: Frontend\n    if: github.ref == 'refs/heads/main'\n")],
    ['frontend job depends on another job', ci.replace('  frontend:\n    name: Frontend\n', '  frontend:\n    name: Frontend\n    needs: cloud\n')],
    ['workflow-level working-directory redirect', ci.replace('jobs:\n', 'defaults:\n  run:\n    working-directory: cloud\n\njobs:\n')],
    ['job-level working-directory redirect', ci.replace('  frontend:\n    name: Frontend\n', '  frontend:\n    name: Frontend\n    defaults:\n      run:\n        working-directory: cloud\n')],
    ['check:visual replaced with build:visual', ci.replace('        run: bun run check:visual', '        run: bun run build:visual')],
    ['failure masked with || true', ci.replace('        run: bun run check:visual', '        run: bun run check:visual || true')],
    ['command wrapped in if false; then ... fi', ci.replace('        run: bun run check:visual', '        run: |\n          if false; then\n            bun run check:visual\n          fi')],
    ['command only echoed', ci.replace('        run: bun run check:visual', '        run: echo "bun run check:visual"')],
    ['pull_request trigger removed', ci.replace('  pull_request:\n', '')],
    ['pull_request path-filtered', ci.replace('  pull_request:\n', "  pull_request:\n    paths: ['src/mcp-apps/**']\n")],
    ['pull_request branch-filtered', ci.replace('  pull_request:\n', '  pull_request:\n    branches: [release]\n')],
    ['pull_request type-filtered', ci.replace('  pull_request:\n', '  pull_request:\n    types: [closed]\n')],
    ['runs before bun install', ci
      .replace(/      - name: Check visual bundle freshness \(check:visual\)\n        run: bun run check:visual\n\n/, '')
      .replace('      - name: Install dependencies (frozen lockfile)\n', '      - name: Check visual bundle freshness (check:visual)\n        run: bun run check:visual\n\n      - name: Install dependencies (frozen lockfile)\n')],
  ];

  for (const [label, mutated] of cases) {
    assert.notEqual(mutated, ci, `mutation "${label}" must actually alter ci.yml`);
    const result = verifyVisualCiGate(mutated);
    assert.equal(result.ok, false, `expected "${label}" to be rejected`);
  }
});

test('check:visual fails when src/index.css changes without regenerating visual.html, and passes after rebuild', () => {
  const dir = createIsolatedVisualWorkspace();
  try {
    const clean = spawnSync(process.execPath, [join(dir, 'scripts', 'build-visual.mjs'), '--check'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(clean.status, 0, `clean check failed:\n${clean.stderr}\n${clean.stdout}`);
    assert.match(clean.stdout, /visual\.html is current/);

    // Mutate src/index.css without regenerating visual.html.
    const indexCssPath = join(dir, 'src', 'index.css');
    const originalCss = readFileSync(indexCssPath, 'utf8');
    writeFileSync(indexCssPath, `${originalCss}\n.ci-visual-stale-probe { opacity: 0.42; }\n`);

    const stale = spawnSync(process.execPath, [join(dir, 'scripts', 'build-visual.mjs'), '--check'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.notEqual(stale.status, 0, 'check:visual must fail after src/index.css changes without regenerating visual.html');
    assert.match(stale.stderr, /visual\.html is stale/);

    // Regenerate visual.html and confirm check:visual passes again.
    const rebuilt = spawnSync(process.execPath, [join(dir, 'scripts', 'build-visual.mjs')], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(rebuilt.status, 0, `rebuild failed:\n${rebuilt.stderr}\n${rebuilt.stdout}`);

    const afterRebuild = spawnSync(process.execPath, [join(dir, 'scripts', 'build-visual.mjs'), '--check'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(afterRebuild.status, 0, `post-rebuild check failed:\n${afterRebuild.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
