// Adapted from Orca's headless-emulator and terminal-history-session-writer.
// Copyright (c) 2026 Lovecast Inc. MIT; see THIRD_PARTY_NOTICES.md.
import headless from '@xterm/headless';
import serialize from '@xterm/addon-serialize';
import unicode from '@xterm/addon-unicode11';
import { StringDecoder } from 'node:string_decoder';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, appendFile, readdir, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { advancePartialEscapeTail } from './orca/terminal-partial-escape-tail.mjs';
import { TerminalMouseModeMirror } from './orca/terminal-mouse-mode-mirror.mjs';
import { serializeWithAbsoluteCursor, readSavedCursorRegister } from './orca/terminal-serialize-absolute-cursor.mjs';

export const LOG_LIMIT = 512 * 1024;
export const SNAPSHOT_LIMIT = 4 * 1024 * 1024;
export const HISTORY_BUDGET = 128 * 1024 * 1024;
/** How much saved output one search reads, newest terminals first. Every
 *  terminal's output passes through this one process, so a search must not
 *  hold it for long. */
export const SEARCH_BUDGET = 32 * 1024 * 1024;
export const SEARCH_LIMIT = 20;
const SNIPPET_CONTEXT = 60;
/** Written over a kept screen when a terminal starts again: cancel any
 *  half-received escape, leave the alternate screen if a full-screen program
 *  died in it, drop mouse reporting, bracketed paste and keyboard flags,
 *  soft-reset, then a dim rule. The old output stays above it.
 *
 *  `?1049l` also restores the cursor saved on entry, and outside the alternate
 *  screen nothing was saved: the cursor would jump home and the rule and the
 *  new shell would overwrite the old lines. So it is sent only when needed. */
const restartSeparator = alternate => `\x18\x1b[0m${alternate ? '\x1b[?1049l' : ''}\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1016l\x1b[?2004l\x1b[=0u\x1b[!p\x1b[?25h\r\n\x1b[2m── restarted ──\x1b[0m\r\n`;
// CSI, OSC (BEL or ST terminated), DCS/PM/APC strings and lone two-byte escapes.
const ANSI = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[ -\/]*[0-~]|[\x00-\x08\x0b-\x1f\x7f]/g;
export const plainText = text => text.replace(ANSI, '');
const activity = record => Date.parse(record.lastActiveAt ?? record.createdAt ?? '') || 0;
const newestFirst = (a, b) => activity(b) - activity(a);
const hash = key => createHash('sha256').update(key).digest('hex');
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
async function atomic(path, value) {
  const temp = `${path}.tmp`;
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
  await rename(temp, path);
}

export class TerminalStateStore {
  constructor(root) { this.root = root; this.states = new Map(); }
  directory(key) { return join(this.root, hash(key)); }
  async ensure(key) {
    if (this.states.has(key)) return this.states.get(key);
    const dir = this.directory(key);
    const saved = await readJson(join(dir, 'checkpoint.json'));
    const state = this.makeState(saved.record);
    await this.parse(state, saved.ansi ?? '');
    state.sequence = saved.sequence ?? 0;
    if (saved.pendingUtf8) state.decoder.write(Buffer.from(saved.pendingUtf8, 'base64'));
    state.partial = saved.partial ?? '';
    if (state.partial) await this.parse(state, state.partial);
    // A checkpoint is installed before the journal is reset. Sequence numbers
    // make a crash between those two writes safe to replay.
    const log = await readFile(join(dir, 'output.log'), 'utf8').catch(() => '');
    for (const line of log.split('\n')) {
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { break; } // torn final append
      if (event.sequence <= state.sequence) continue;
      if (event.at) state.record.lastActiveAt = event.at;
      if (event.kind === 'resize') {
        state.terminal.resize(event.cols, event.rows);
        Object.assign(state.record, { cols: event.cols, rows: event.rows });
      } else {
        const data = event.bytes === undefined ? event.data : state.decoder.write(Buffer.from(event.bytes, 'base64'));
        await this.parse(state, data);
        state.partial = advancePartialEscapeTail(state.partial, data);
      }
      state.sequence = event.sequence;
    }
    state.logBytes = Buffer.byteLength(log);
    this.states.set(key, state);
    return state;
  }
  makeState(record) {
    const terminal = new headless.Terminal({ cols: record.cols, rows: record.rows, scrollback: 5000, allowProposedApi: true, logLevel: 'off', vtExtensions: { kittyKeyboard: true } });
    const serializer = new serialize.SerializeAddon();
    terminal.loadAddon(serializer);
    terminal.loadAddon(new unicode.Unicode11Addon());
    terminal.unicode.activeVersion = '11';
    const state = { terminal, serializer, mouseModes: new TerminalMouseModeMirror(), record: { ...record }, sequence: 0, partial: '', decoder: new StringDecoder('utf8'), logBytes: 0 };
    terminal.onTitleChange(title => { state.title = title; });
    // Host observes these values; terminal-controlled text never becomes a path
    // to execute without the Rust launch boundary validating it.
    terminal.parser.registerOscHandler(7, data => {
      try { const url = new URL(data); if (url.protocol === 'file:' && (!url.hostname || ['localhost', hostname(), process.env.HOSTNAME].some(host => host?.toLowerCase() === url.hostname.toLowerCase()))) state.record.cwd = decodeURIComponent(url.pathname); } catch {}
      return false;
    });
    return state;
  }
  parse(state, data) {
    state.mouseModes.scan(data);
    return new Promise(resolve => state.terminal.write(data, resolve));
  }
  serialize(state) {
    let scrollback = 5000;
    let ansi;
    do {
      ansi = serializeWithAbsoluteCursor(state.serializer, state.terminal, { scrollback }, readSavedCursorRegister(state.terminal));
      scrollback = Math.floor(scrollback / 2);
    } while (Buffer.byteLength(ansi) > SNAPSHOT_LIMIT && scrollback > 0);
    if (Buffer.byteLength(ansi) > SNAPSHOT_LIMIT) throw new Error('Terminal snapshot exceeds its storage budget');
    // SerializeAddon omits mouse encoding and Kitty keyboard negotiation.
    // Follow Orca's mode mirror and private-core flags reader so a restored
    // interactive CLI gets the same input protocol as its live terminal.
    if (state.mouseModes.sgrMouseMode) ansi += '\x1b[?1006h';
    if (state.mouseModes.sgrMousePixelsMode) ansi += '\x1b[?1016h';
    const flags = state.terminal._core?.coreService?.kittyKeyboard?.flags;
    if (typeof flags === 'number' && flags > 0) ansi += `\x1b[=${flags}u`;
    return ansi;
  }
  async checkpoint(key, state) {
    const dir = this.directory(key);
    await atomic(join(dir, 'checkpoint.json'), { record: state.record, sequence: state.sequence, ansi: this.serialize(state), partial: state.partial, pendingUtf8: state.decoder.lastNeed ? state.decoder.lastChar.subarray(0, state.decoder.lastTotal - state.decoder.lastNeed).toString('base64') : '' });
    await writeFile(join(dir, 'output.log'), '', { mode: 0o600 });
    state.logBytes = 0;
    // The record alone, so listing history never parses whole screens.
    await atomic(join(dir, 'record.json'), state.record);
  }
  /** Start a terminal under `key`. With `keep`, a saved screen survives: the
   *  new process writes below the old output instead of over a blank one. */
  async create(key, record, { keep = false } = {}) {
    const previous = keep ? await this.ensure(key).catch(() => null) : null;
    if (!previous) this.states.get(key)?.terminal.dispose();
    await mkdir(this.directory(key), { recursive: true, mode: 0o700 });
    if (previous) {
      previous.decoder = new StringDecoder('utf8');
      await this.parse(previous, restartSeparator(previous.terminal.buffer.active.type === 'alternate'));
      previous.partial = '';
      previous.terminal.resize(record.cols, record.rows);
      previous.record = { ...record, lastActiveAt: new Date().toISOString() };
      previous.sequence++;
      await this.checkpoint(key, previous);
      return previous.record;
    }
    const state = this.makeState({ ...record, lastActiveAt: record.lastActiveAt ?? record.createdAt });
    this.states.set(key, state);
    await this.checkpoint(key, state);
    return state.record;
  }
  async increment(key, event) {
    const state = await this.ensure(key);
    if (event.generation !== state.record.generation) return null;
    const sequence = ++state.sequence;
    let data = '';
    state.title = undefined;
    if (event.kind === 'resize') {
      state.terminal.resize(event.cols, event.rows);
      Object.assign(state.record, { cols: event.cols, rows: event.rows });
    } else {
      data = state.decoder.write(Buffer.from(event.bytes, 'base64'));
      await this.parse(state, data);
      state.partial = advancePartialEscapeTail(state.partial, data);
      state.record.lastActiveAt = new Date().toISOString();
    }
    const record = event.kind === 'resize' ? { kind: 'resize', cols: event.cols, rows: event.rows, sequence } : { kind: 'data', bytes: event.bytes, sequence, at: state.record.lastActiveAt };
    const line = JSON.stringify(record) + '\n';
    await appendFile(join(this.directory(key), 'output.log'), line, { mode: 0o600 });
    state.logBytes += Buffer.byteLength(line);
    if (state.logBytes >= LOG_LIMIT) await this.checkpoint(key, state);
    // The last window title this write set, for the host to read a topic from.
    return { generation: state.record.generation, sequence, data, title: state.title };
  }
  async describe(key) {
    const state = await this.ensure(key);
    const result = { record: state.record, sequence: state.sequence };
    this.releaseEnded(key, state);
    return result;
  }
  async snapshot(key) {
    const state = await this.ensure(key);
    const result = { record: state.record, sequence: state.sequence, ansi: this.serialize(state) + state.partial };
    this.releaseEnded(key, state);
    return result;
  }
  releaseEnded(key, state) {
    if (state.record.status !== 'running') {
      this.states.delete(key);
      state.terminal.dispose();
    }
  }
  async update(key, changes) {
    const state = await this.ensure(key);
    if (changes.generation && changes.generation !== state.record.generation) {
      this.releaseEnded(key, state);
      return state.record;
    }
    const closed = state.record.status === 'closed';
    Object.assign(state.record, changes);
    if (changes.status) state.sequence++;
    if (closed) state.record.status = 'closed';
    else if (state.record.status === 'closed') state.record.closedAt = new Date().toISOString();
    await this.checkpoint(key, state);
    if (state.record.status !== 'running') {
      this.releaseEnded(key, state);
      await this.prune();
    }
    return state.record;
  }
  /** Every saved record with its directory, the live copy winning. Reads
   *  `record.json`, falling back to the checkpoint for terminals saved
   *  before it existed. */
  async records() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const found = [];
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
      const dir = join(this.root, entry.name);
      try {
        let record = await readJson(join(dir, 'record.json')).catch(() => null);
        record ??= (await readJson(join(dir, 'checkpoint.json'))).record;
        const live = [...this.states.values()].find(s => s.record.terminalId === record.terminalId && s.record.workspaceId === record.workspaceId);
        found.push({ dir, record: live ? live.record : record });
      } catch {} // a damaged terminal does not hide the rest
    }
    return found;
  }
  async inventory(workspaceId) {
    return (await this.records()).map(f => f.record).filter(r => r.workspaceId === workspaceId && r.status !== 'closed');
  }
  /** Every terminal, closed ones included, newest activity first. */
  async history(workspaceIds) {
    const scope = Array.isArray(workspaceIds) ? new Set(workspaceIds) : null;
    return (await this.records()).map(f => f.record).filter(r => !scope || scope.has(r.workspaceId)).sort(newestFirst);
  }
  /** Bring a closed terminal back into its workspace, ended and with its
   *  output, without starting a process. */
  async reopen(key) {
    const state = await this.ensure(key);
    if (state.record.status === 'closed') {
      state.record.status = 'exited';
      delete state.record.closedAt;
      state.sequence++;
      await this.checkpoint(key, state);
    }
    const record = state.record;
    this.releaseEnded(key, state);
    return record;
  }
  async remove(key) {
    this.states.get(key)?.terminal.dispose();
    this.states.delete(key);
    await rm(this.directory(key), { recursive: true, force: true });
    return null;
  }
  /** Saved output that contains `query`, one hit per terminal. */
  async search(query, workspaceIds, limit = SEARCH_LIMIT) {
    const needle = String(query ?? '').trim().toLowerCase();
    if (needle.length < 2) return [];
    const scope = Array.isArray(workspaceIds) ? new Set(workspaceIds) : null;
    const found = (await this.records()).filter(f => !scope || scope.has(f.record.workspaceId)).sort((a, b) => newestFirst(a.record, b.record));
    const hits = [];
    let budget = SEARCH_BUDGET;
    for (const { dir, record } of found) {
      if (hits.length >= Math.min(limit, SEARCH_LIMIT) || budget <= 0) break;
      const label = [record.title, record.agentTitle, record.command].filter(Boolean).join(' ');
      let text = '';
      try {
        const saved = await readJson(join(dir, 'checkpoint.json'));
        text = saved.ansi ?? '';
        const log = await readFile(join(dir, 'output.log'), 'utf8').catch(() => '');
        for (const line of log.split('\n')) {
          if (!line) continue;
          try { const event = JSON.parse(line); if (event.kind !== 'resize') text += event.bytes === undefined ? event.data ?? '' : Buffer.from(event.bytes, 'base64').toString('utf8'); } catch { break; }
        }
      } catch {}
      budget -= text.length;
      const plain = plainText(text).replace(/\s+/g, ' ');
      const at = plain.toLowerCase().indexOf(needle);
      if (at < 0 && !label.toLowerCase().includes(needle)) continue;
      const snippet = at < 0 ? '' : `${at > SNIPPET_CONTEXT ? '…' : ''}${plain.slice(Math.max(0, at - SNIPPET_CONTEXT), at + needle.length + SNIPPET_CONTEXT).trim()}${at + needle.length + SNIPPET_CONTEXT < plain.length ? '…' : ''}`;
      hits.push({ record, snippet });
    }
    return hits;
  }
  async prune() {
    const files = [];
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
      const path = join(this.root, entry.name);
      try {
        const saved = await readJson(join(path, 'checkpoint.json'));
        const info = await stat(join(path, 'checkpoint.json'));
        const log = await stat(join(path, 'output.log')).catch(() => ({ size: 0 }));
        files.push({ path, saved, bytes: info.size + log.size, age: info.mtimeMs });
      } catch {}
    }
    let total = files.reduce((n, f) => n + f.bytes, 0);
    for (const f of files.sort((a, b) => a.age - b.age)) {
      if (total <= HISTORY_BUDGET) break;
      if (f.saved.record.status === 'running') continue;
      const record = { ...f.saved.record, historyTruncated: true };
      await atomic(join(f.path, 'checkpoint.json'), { ...f.saved, ansi: '', partial: '', record });
      await atomic(join(f.path, 'record.json'), record);
      await writeFile(join(f.path, 'output.log'), '');
      total -= f.bytes;
    }
  }
  async layout(workspaceId, value) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const path = join(this.root, `layout-${hash(workspaceId)}.json`);
    if (value !== undefined) {
      if (Buffer.byteLength(JSON.stringify(value)) > 256 * 1024) throw new Error('Terminal layout is too large');
      await atomic(path, value);
      return value;
    }
    return readJson(path).catch(() => null);
  }
  dispose() { for (const s of this.states.values()) s.terminal.dispose(); this.states.clear(); }
}
