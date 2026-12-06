// An organization's locked Factory rules cross from Bridge Cloud
// (`FACTORY_POLICY_KEYS` in cloud/src/policy.ts) to the desktop
// (`FactoryOrgPolicy` in bridge-core, which refuses unknown keys). A key the
// cloud sends that the desktop does not read would refuse every governed
// run, so the two lists must match. The desktop may not read cloud/ itself
// (cloud-isolation.test.mjs), so the comparison lives here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function cloudKeys(source) {
  const list = /export const FACTORY_POLICY_KEYS = \[([^\]]*)\]/.exec(source)?.[1];
  assert.ok(list, 'FACTORY_POLICY_KEYS in cloud/src/policy.ts');
  return [...list.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
}

export function desktopKeys(source) {
  const body = /pub struct FactoryOrgPolicy \{([^}]*)\}/.exec(source)?.[1];
  assert.ok(body, 'FactoryOrgPolicy in bridge-core/src/factory/org_policy.rs');
  return [...body.matchAll(/pub ([a-z_]+):/g)].map((match) => match[1]);
}

test('the cloud sends exactly the Factory rules the desktop reads', () => {
  const cloud = cloudKeys(readFileSync(join(root, 'cloud/src/policy.ts'), 'utf8'));
  const desktop = desktopKeys(readFileSync(join(root, 'src-tauri/bridge-core/src/factory/org_policy.rs'), 'utf8'));
  assert.equal(cloud.length, 8);
  assert.deepEqual([...cloud].sort(), [...desktop].sort());
});

test('the parsers read the shapes they are given', () => {
  assert.deepEqual(cloudKeys('export const FACTORY_POLICY_KEYS = [\n  "max_tier",\n  "ci_required",\n] as const;'), ['max_tier', 'ci_required']);
  assert.deepEqual(
    desktopKeys('pub struct FactoryOrgPolicy {\n    #[serde(default)]\n    pub max_tier: Option<AutonomyTier>,\n    pub ci_required: Option<bool>,\n}'),
    ['max_tier', 'ci_required'],
  );
});
