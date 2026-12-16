import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, appendFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import headless from '@xterm/headless';
import { TerminalStateStore } from './state.mjs';

const record = { workspaceId: 'w', terminalId: 't', generation: 'first', title: 'Shell', cwd: '/tmp', agentId: null, rows: 12, cols: 40, status: 'running', createdAt: '2026-09-10T00:00:00Z' };
async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-terminal-state-'));
  const store = new TerminalStateStore(root);
  try { await store.create('w:t', record); await fn(store, root); }
  finally { store.dispose(); await rm(root, { recursive: true, force: true }); }
}
const write = (store, text) => store.increment('w:t', { generation: 'first', bytes: Buffer.from(text).toString('base64') });
const visible = terminal => Array.from({ length: terminal.rows }, (_, row) => terminal.buffer.active.getLine(terminal.buffer.active.baseY + row)?.translateToString(true) ?? '');
async function replay(snapshot, continuation = '') {
  const terminal = new headless.Terminal({ rows: snapshot.record.rows, cols: snapshot.record.cols, allowProposedApi: true, vtExtensions: { kittyKeyboard: true } });
  await new Promise(resolve => terminal.write(snapshot.ansi + continuation, resolve));
  return terminal;
}

test('journal restores output produced without a UI and ignores a torn final append', () => fixture(async (store, root) => {
  await write(store, 'first\r\nsecond');
  await appendFile(join(store.directory('w:t'), 'output.log'), '{"unfinished":');
  const reopened = new TerminalStateStore(root);
  try {
    const snapshot = await reopened.snapshot('w:t');
    assert.equal(snapshot.sequence, 1);
    const terminal = await replay(snapshot);
    assert.deepEqual(visible(terminal).slice(0, 2), ['first', 'second']);
    terminal.dispose();
  } finally { reopened.dispose(); }
}));

test('UTF-8 split across PTY reads is emitted intact', () => fixture(async store => {
  const bytes = Buffer.from('हैलो 🌍');
  let output = '';
  for (const byte of bytes) output += (await store.increment('w:t', { generation: 'first', bytes: Buffer.from([byte]).toString('base64') })).data;
  assert.equal(output, 'हैलो 🌍');
}));

test('Orca partial-escape helper restores a sequence split at snapshot time', () => fixture(async store => {
  await write(store, 'hello\x1b[3');
  const snapshot = await store.snapshot('w:t');
  assert.ok(snapshot.ansi.endsWith('\x1b[3'));
  const terminal = await replay(snapshot, '1m red');
  assert.equal(visible(terminal)[0], 'hello red');
  terminal.dispose();
}));

test('alternate screen, cursor and continued output match uninterrupted rendering', () => fixture(async store => {
  await write(store, 'normal\x1b[?1049h\x1b[2J\x1b[3;4Hagent\x1b[5;2H');
  const snapshot = await store.snapshot('w:t');
  const restored = await replay(snapshot, 'next');
  await write(store, 'next');
  const live = (await store.ensure('w:t')).terminal;
  assert.equal(restored.buffer.active.type, 'alternate');
  assert.deepEqual(visible(restored), visible(live));
  assert.equal(restored.buffer.active.cursorX, live.buffer.active.cursorX);
  restored.dispose();
}));

test('resize records retain dimensions and ordering across a restart', () => fixture(async (store, root) => {
  await write(store, 'before');
  await store.increment('w:t', { kind: 'resize', generation: 'first', rows: 16, cols: 60 });
  await write(store, '\r\nafter');
  const reopened = new TerminalStateStore(root);
  try {
    const snapshot = await reopened.snapshot('w:t');
    assert.equal(snapshot.sequence, 3);
    assert.equal(snapshot.record.cols, 60);
    assert.equal(snapshot.record.rows, 16);
  } finally { reopened.dispose(); }
}));

test('stale generations cannot write to or settle a replacement process', () => fixture(async store => {
  await store.create('w:t', { ...record, generation: 'second' });
  assert.equal(await write(store, 'stale'), null);
  await store.update('w:t', { generation: 'first', status: 'exited' });
  assert.equal((await store.snapshot('w:t')).record.status, 'running');
}));

test('close remains closed when its process reports exit later', () => fixture(async store => {
  await store.update('w:t', { status: 'closed' });
  await store.update('w:t', { generation: 'first', status: 'exited' });
  assert.deepEqual(await store.inventory('w'), []);
}));

test('reading ended history does not retain a hidden terminal emulator', () => fixture(async store => {
  await write(store, 'saved output');
  await store.update('w:t', { status: 'exited' });
  assert.equal(store.states.size, 0);
  assert.ok((await store.snapshot('w:t')).ansi.includes('saved output'));
  assert.equal(store.states.size, 0);
  assert.equal((await store.describe('w:t')).record.status, 'exited');
  assert.equal(store.states.size, 0);
}));

test('restored CLIs retain mouse encoding and negotiated keyboard modes', () => fixture(async (store, root) => {
  await write(store, '\x1b[?1002;100');
  await write(store, '6h\x1b[>3u');
  await store.checkpoint('w:t', await store.ensure('w:t'));
  const reopened = new TerminalStateStore(root);
  try {
    const terminal = await replay(await reopened.snapshot('w:t'));
    assert.equal(terminal.modes.mouseTrackingMode, 'drag');
    assert.equal(terminal._core.mouseStateService.activeEncoding, 'SGR');
    assert.equal(terminal._core.coreService.kittyKeyboard.flags, 3);
    terminal.dispose();
    await write(reopened, '\x1bc');
    const reset = await replay(await reopened.snapshot('w:t'));
    assert.equal(reset.modes.mouseTrackingMode, 'none');
    assert.equal(reset._core.coreService.kittyKeyboard.flags, 0);
    reset.dispose();
  } finally { reopened.dispose(); }
}));

test('checkpoint replay does not duplicate an older retained journal', () => fixture(async (store, root) => {
  await write(store, 'one');
  const log = await readFile(join(store.directory('w:t'), 'output.log'));
  await store.checkpoint('w:t', await store.ensure('w:t'));
  await appendFile(join(store.directory('w:t'), 'output.log'), log);
  const reopened = new TerminalStateStore(root);
  try {
    const terminal = await replay(await reopened.snapshot('w:t'));
    assert.equal(visible(terminal)[0], 'one');
    terminal.dispose();
  } finally { reopened.dispose(); }
}));

test('workspace layouts persist independently with bounded payloads', () => fixture(async (store, root) => {
  const layout = { version: 1, activeLeafId: 't', tabs: [] };
  await store.layout('w', layout);
  const reopened = new TerminalStateStore(root);
  try {
    assert.deepEqual(await reopened.layout('w'), layout);
    assert.equal(await reopened.layout('other'), null);
    await assert.rejects(store.layout('w', 'x'.repeat(300_000)), /too large/);
  } finally { reopened.dispose(); }
}));


test('UTF-8 pending at a checkpoint survives a history runtime restart', () => fixture(async (store, root) => {
  const bytes = Buffer.from('🌍');
  await store.increment('w:t', { generation: 'first', bytes: bytes.subarray(0, 2).toString('base64') });
  await store.checkpoint('w:t', await store.ensure('w:t'));
  const reopened = new TerminalStateStore(root);
  try {
    const frame = await reopened.increment('w:t', { generation: 'first', bytes: bytes.subarray(2).toString('base64') });
    assert.equal(frame.data, '🌍');
    const terminal = await replay(await reopened.snapshot('w:t'));
    assert.equal(visible(terminal)[0], '🌍');
    terminal.dispose();
  } finally { reopened.dispose(); }
}));

// feat/terminal-history: testing/feat-terminal-history.md S1-S8.
const lines = terminal => Array.from({ length: terminal.buffer.normal.length }, (_, row) => terminal.buffer.normal.getLine(row)?.translateToString(true) ?? '');

test('S1 a kept restart writes below the old output; a plain create starts blank', () => fixture(async store => {
  await write(store, 'old output');
  await store.update('w:t', { generation: 'first', status: 'exited', exitCode: 0 });
  const kept = await store.create('w:t', { ...record, generation: 'second' }, { keep: true });
  assert.equal(kept.generation, 'second');
  assert.equal(kept.status, 'running');
  await store.increment('w:t', { generation: 'second', bytes: Buffer.from('new prompt').toString('base64') });
  const terminal = await replay(await store.snapshot('w:t'));
  const text = lines(terminal).join('\n');
  assert.ok(text.indexOf('old output') < text.indexOf('── restarted ──'), text);
  assert.ok(text.indexOf('── restarted ──') < text.indexOf('new prompt'), text);
  terminal.dispose();
  await store.create('w:t', { ...record, generation: 'third' });
  const blank = await replay(await store.snapshot('w:t'));
  assert.ok(!lines(blank).join('\n').includes('old output'));
  blank.dispose();
}));

test('S1 a kept restart leaves every old line intact and writes below the cursor', () => fixture(async store => {
  await write(store, 'line one\r\nline two\r\nline three\r\n$ ');
  await store.update('w:t', { generation: 'first', status: 'exited', exitCode: 0 });
  await store.create('w:t', { ...record, generation: 'second' }, { keep: true });
  await store.increment('w:t', { generation: 'second', bytes: Buffer.from('new prompt').toString('base64') });
  const terminal = await replay(await store.snapshot('w:t'));
  const rows = lines(terminal).filter(Boolean);
  assert.deepEqual(rows.slice(0, 5), ['line one', 'line two', 'line three', '$ ', '── restarted ──'], rows.join('\n'));
  assert.equal(rows[5], 'new prompt');
  terminal.dispose();
}));

test('S2 a terminal that died in the alternate screen restarts on the normal screen', () => fixture(async store => {
  await write(store, 'shell history\r\n\x1b[?1049h\x1b[2J\x1b[Hfull screen tui\x1b[?1000h\x1b[?2004h');
  await store.update('w:t', { generation: 'first', status: 'exited' });
  await store.create('w:t', { ...record, generation: 'second' }, { keep: true });
  const terminal = await replay(await store.snapshot('w:t'));
  assert.equal(terminal.buffer.active.type, 'normal');
  assert.equal(terminal.modes.mouseTrackingMode, 'none');
  assert.equal(terminal.modes.bracketedPasteMode, false);
  assert.ok(lines(terminal).join('\n').includes('shell history'));
  terminal.dispose();
}));

test('S3 closing stamps closedAt; the workspace list skips it and history keeps it', () => fixture(async store => {
  await store.update('w:t', { status: 'closed' });
  assert.deepEqual(await store.inventory('w'), []);
  const [closed] = await store.history();
  assert.equal(closed.status, 'closed');
  assert.ok(Date.parse(closed.closedAt) > 0);
}));

test('S4 history filters by workspace and sorts by last activity', () => fixture(async store => {
  await store.create('w:old', { ...record, terminalId: 'old', createdAt: '2026-01-01T00:00:00Z', lastActiveAt: '2026-01-01T00:00:00Z' });
  await store.create('x:other', { ...record, workspaceId: 'x', terminalId: 'other', createdAt: '2026-02-01T00:00:00Z', lastActiveAt: '2026-02-01T00:00:00Z' });
  await write(store, 'fresh');
  assert.deepEqual((await store.history()).map(r => r.terminalId), ['t', 'other', 'old']);
  assert.deepEqual((await store.history(['w'])).map(r => r.terminalId), ['t', 'old']);
  assert.deepEqual(await store.history([]), []);
}));

test('S5 reopen brings a closed terminal back ended, and leaves others alone', () => fixture(async store => {
  await write(store, 'kept');
  await store.update('w:t', { status: 'closed' });
  const reopened = await store.reopen('w:t');
  assert.equal(reopened.status, 'exited');
  assert.equal(reopened.closedAt, undefined);
  assert.deepEqual((await store.inventory('w')).map(r => r.terminalId), ['t']);
  assert.ok((await store.snapshot('w:t')).ansi.includes('kept'));
  assert.equal((await store.reopen('w:t')).status, 'exited');
}));

test('S6 delete removes a terminal and tolerates an unknown key', () => fixture(async store => {
  await store.update('w:t', { status: 'closed' });
  await store.remove('w:t');
  assert.deepEqual(await store.history(), []);
  await store.remove('w:missing');
}));

test('S7 output advances lastActiveAt across a checkpoint and a restart', () => fixture(async (store, root) => {
  const before = (await store.history())[0].lastActiveAt;
  await new Promise(resolve => setTimeout(resolve, 5));
  await write(store, 'activity');
  const live = (await store.history())[0].lastActiveAt;
  assert.ok(Date.parse(live) > Date.parse(before));
  const reopened = new TerminalStateStore(root);
  try {
    assert.equal((await reopened.snapshot('w:t')).record.lastActiveAt, live);
    await reopened.update('w:t', { generation: 'first', status: 'exited' });
    assert.equal((await reopened.history())[0].lastActiveAt, live);
  } finally { reopened.dispose(); }
}));

test('S8 search finds plain text in saved output with a snippet, one hit per terminal', () => fixture(async store => {
  await write(store, '$ cargo test\r\n\x1b[31mFAILED\x1b[0m tests::Bridge_History_Case\r\n');
  await store.update('w:t', { generation: 'first', status: 'exited' });
  await store.checkpoint('w:t', await store.ensure('w:t'));
  await write(store, ''); // no-op on an ended generation
  await store.create('x:o', { ...record, workspaceId: 'x', terminalId: 'o' });
  await store.increment('x:o', { generation: 'first', bytes: Buffer.from('bridge_history_case again').toString('base64') });
  const hits = await store.search('BRIDGE_history');
  assert.deepEqual(hits.map(h => h.record.terminalId).sort(), ['o', 't']);
  const mine = hits.find(h => h.record.terminalId === 't');
  assert.match(mine.snippet, /FAILED tests::Bridge_History_Case/);
  assert.ok(!mine.snippet.includes('\x1b'));
  assert.deepEqual((await store.search('bridge_history', ['x'])).map(h => h.record.terminalId), ['o']);
  assert.equal((await store.search('bridge_history', undefined, 1)).length, 1);
  assert.deepEqual(await store.search('b'), []);
  assert.deepEqual(await store.search('nothing like this'), []);
}));

// testing/fix-fleet-typed-agents.md S1, S2.
const increment = (store, text) => store.increment('w:t', { generation: 'first', bytes: Buffer.from(text).toString('base64') });

test('a write reports the last window title it set, also across a split escape', () => fixture(async store => {
  assert.equal((await increment(store, 'plain output')).title, undefined);
  assert.equal((await increment(store, '\x1b]0;one\x07\x1b]2;✳ two\x1b\\')).title, '✳ two');
  assert.equal((await increment(store, 'more output')).title, undefined);
  assert.equal((await increment(store, '\x1b]0;half a ti')).title, undefined);
  assert.equal((await increment(store, 'tle\x07')).title, 'half a title');
  assert.equal((await increment(store, '\x1b]0;\x07')).title, '');
}));

test('search finds a terminal by what its agent called the conversation', () => fixture(async store => {
  await store.update('w:t', { agentTitle: 'WAL file growth' });
  assert.deepEqual((await store.search('wal file')).map(hit => hit.record.terminalId), ['t']);
}));
