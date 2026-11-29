// The Cloud API in cloud/ is a separate package and Worker. The desktop app
// talks to it over HTTP only, so nothing in src/ or src-tauri/ may import,
// include or path-reference a file under cloud/, and the root build must not
// pick it up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cloudDir = join(root, 'cloud') + sep;

const SKIP_DIRS = new Set(['node_modules', 'target', 'gen', 'resources', 'icons', '.worktrees']);
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|rs)$/;
// import x from '…', import('…'), require('…'), export … from '…'
const JS_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
// include_str!("…"), include_bytes!("…"), include!("…"), #[path = "…"]
const RUST_PATH = /(?:include(?:_str|_bytes)?!\s*\(\s*|#\[path\s*=\s*)"([^"]+)"/g;

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* sourceFiles(join(dir, entry.name));
    } else if (SOURCE.test(entry.name)) {
      yield join(dir, entry.name);
    }
  }
}

/** Specifiers in `text` that resolve into cloud/ from `file`. */
export function cloudReferences(file, text) {
  const found = [];
  const patterns = file.endsWith('.rs') ? [RUST_PATH] : [JS_SPECIFIER];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const spec = match[1];
      if (spec === 'bridge-cloud' || spec.startsWith('bridge-cloud/')) {
        found.push(spec);
      } else if (spec.startsWith('.')) {
        if ((resolve(dirname(file), spec) + sep).startsWith(cloudDir)) found.push(spec);
      }
    }
  }
  return found;
}

test('cloudReferences catches imports and includes that reach cloud/', () => {
  const tsFile = join(root, 'src', 'components', 'x.ts');
  assert.deepEqual(cloudReferences(tsFile, 'import { a } from "../../cloud/src/routes";'), [
    '../../cloud/src/routes',
  ]);
  assert.deepEqual(cloudReferences(tsFile, "const m = await import('../../cloud/src/auth');"), [
    '../../cloud/src/auth',
  ]);
  assert.deepEqual(cloudReferences(tsFile, 'import x from "bridge-cloud";'), ['bridge-cloud']);
  assert.deepEqual(cloudReferences(tsFile, 'import { cloud } from "./cloud/sync";'), []);
  const rsFile = join(root, 'src-tauri', 'bridge-core', 'src', 'sync.rs');
  assert.deepEqual(
    cloudReferences(rsFile, 'const SQL: &str = include_str!("../../../cloud/migrations/0001_directory.sql");'),
    ['../../../cloud/migrations/0001_directory.sql'],
  );
});

test('nothing in src/ or src-tauri/ reaches into cloud/', () => {
  const offenders = [];
  for (const top of ['src', 'src-tauri']) {
    for (const file of sourceFiles(join(root, top))) {
      for (const spec of cloudReferences(file, readFileSync(file, 'utf8'))) {
        offenders.push(`${relative(root, file)}: ${spec}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test('the root build, tests and workspaces leave cloud/ out', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.ok(!(pkg.workspaces ?? []).some((w) => w.startsWith('cloud')), 'cloud/ is not a bun workspace');
  const appConfig = readFileSync(join(root, 'tsconfig.app.json'), 'utf8');
  assert.match(appConfig, /"include":\s*\["src"\]/, 'root tsc covers src/ only');
  const vite = readFileSync(join(root, 'vite.config.ts'), 'utf8');
  assert.match(vite, /include:\s*\["src\/\*\*\/\*\.\{test,spec\}\.\{ts,tsx\}"\]/, 'root vitest covers src/ only');
});
