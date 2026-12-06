// Bridge Factory: run one command inside @anthropic-ai/sandbox-runtime (srt).
//
//   node srt_run.mjs <package dir> <settings.json> check
//   node srt_run.mjs <package dir> <settings.json> <guardrail|allowlist> -- <argv...>
//
// Bridge embeds this file in its binary and writes it next to each sandbox's
// settings, outside anything the sandbox may write.
//
// Why not the `srt` CLI: its allow list refuses `*`, so it cannot express
// "the public internet, but nothing local". The library can, through the ask
// callback, which decides every destination no rule decided. srt itself
// still refuses a *name* that resolves to a loopback, private, link-local or
// metadata address, but it dials an *IP literal* the callback allows as is,
// so literals are classified here.
//
// Exit codes: the command's own status, or 125 when the sandbox itself could
// not run (bad settings, srt missing, startup failure).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const fail = (message) => {
  process.stderr.write(`bridge-srt: ${message}\n`);
  process.exit(125);
};

const args = process.argv.slice(2);
const [packageDir, settingsPath, mode] = args;
const checkOnly = mode === 'check';
if (!packageDir || !settingsPath || !mode) fail('usage: srt_run.mjs <package dir> <settings.json> <check|guardrail|allowlist> [-- <argv...>]');
if (!checkOnly && mode !== 'guardrail' && mode !== 'allowlist') fail(`unknown egress mode ${mode}`);
const separator = args.indexOf('--');
const argv = separator === 3 ? args.slice(4) : [];
if (!checkOnly && argv.length === 0) fail('no command after --');

let srt;
try {
  srt = await import(pathToFileURL(join(packageDir, 'dist', 'index.js')).href);
} catch (error) {
  fail(`could not load @anthropic-ai/sandbox-runtime from ${packageDir}: ${error.message}`);
}
const { SandboxManager, SandboxRuntimeConfigSchema } = srt;
if (!SandboxManager || !SandboxRuntimeConfigSchema) fail(`${packageDir} is not a sandbox-runtime this script supports`);

let config;
try {
  config = JSON.parse(readFileSync(settingsPath, 'utf8'));
} catch (error) {
  fail(`could not read ${settingsPath}: ${error.message}`);
}
const parsed = SandboxRuntimeConfigSchema.safeParse(config);
if (!parsed.success) {
  const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
  fail(`the sandbox settings do not validate: ${issues}`);
}
if (checkOnly) process.exit(0);

// One BlockList per family: a single list matches IPv4 addresses against its
// IPv6 rules through ::ffff:0:0/96, which would refuse every IPv4 literal.
const refused4 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) refused4.addSubnet(net, prefix, 'ipv4');
const refused6 = new BlockList();
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['100::', 64], ['2001::', 23],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) refused6.addSubnet(net, prefix, 'ipv6');

// Private networks an organization opened (EgressPolicy CIDRs), as literals.
const opened = new BlockList();
for (const cidr of (process.env.BRIDGE_SRT_OPEN_CIDRS ?? '').split(',').filter(Boolean)) {
  const [net, prefix] = cidr.split('/');
  if (isIP(net) && Number.isInteger(Number(prefix))) opened.addSubnet(net, Number(prefix), isIP(net) === 6 ? 'ipv6' : 'ipv4');
}

const deny = (reason) => (SandboxManager.askCallbackDenyReason ? { allow: false, reason } : false);
const ask = async ({ host }) => {
  const bare = String(host).replace(/^\[(.*)\]$/, '$1');
  const family = isIP(bare);
  if (family === 0) {
    // A name no allow or deny rule decided.
    return mode === 'guardrail' ? true : deny(`${bare} is not on this task's egress allowlist`);
  }
  const type = family === 6 ? 'ipv6' : 'ipv4';
  if (opened.check(bare, type)) return true;
  if ((family === 6 ? refused6 : refused4).check(bare, type)) return deny(`${bare} is a local, private or metadata address`);
  return mode === 'guardrail' ? true : deny(`${bare} is not on this task's egress allowlist`);
};

// The wrapped command is a /bin/sh string: quote every argument.
const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
const command = argv.map(quote).join(' ');

try {
  await SandboxManager.initialize(parsed.data, ask);
} catch (error) {
  fail(`the sandbox could not start: ${error.message}`);
}
let wrapped;
try {
  wrapped = await SandboxManager.wrapWithSandbox(command);
} catch (error) {
  fail(`the command could not be wrapped: ${error.message}`);
}
const child = spawn(wrapped, { shell: true, stdio: 'inherit' });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('error', (error) => fail(`the command could not start: ${error.message}`));
child.on('exit', async (code, signal) => {
  try {
    SandboxManager.cleanupAfterCommand?.();
    await SandboxManager.reset();
  } catch {
    // The command's own status is what the caller needs.
  }
  const signals = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
  process.exit(code ?? (signal ? 128 + (signals[signal] ?? 1) : 1));
});
