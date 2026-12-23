// Following the chat in front: matching tab labels to sessions, reading titles, pairing by session id, filtering.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { inChat, matchChat, tabLabel, Titles } = require('../dist/chats.js');
const { ancestorsOf, cachedOwner, findInstances, forgetOwner, hasOwnerEntry, isInsideVSCode, resolveOwner } = require('../dist/discovery.js');
const { pairSessions } = require('../dist/groups.js');
const { toActivity } = require('../dist/hook.js');

const titles = (entries) => new Map(Object.entries(entries));

test('a tab label is the title, cut after 24 characters when longer than 25', () => {
  assert.equal(tabLabel('x'.repeat(25)), 'x'.repeat(25));
  assert.equal(tabLabel('x'.repeat(26)), `${'x'.repeat(24)}…`);
});

test('a label matches only when exactly one known session fits', () => {
  const long = 'Refactor the authentication module';
  assert.equal(matchChat(tabLabel(long), [tabLabel(long)], titles({ a: long, b: 'Other' })), 'a');
  assert.equal(matchChat('Other', ['Other'], titles({ b: 'Other' })), 'b');
  // Two titles with the same first 24 characters
  assert.equal(matchChat(tabLabel(long), [tabLabel(long)], titles({ a: long, b: 'Refactor the authentication tests' })), undefined);
  assert.equal(matchChat('Unknown', ['Unknown'], titles({ a: 'Other' })), undefined);
  assert.equal(matchChat('Claude Code', ['Claude Code'], titles({ a: 'Claude Code' })), undefined);
});

test('chats with the same title (told apart by trailing spaces) are ambiguous', () => {
  const known = titles({ a: 'Same' });
  assert.equal(matchChat('Same', ['Same', 'Same '], known), undefined);
  assert.equal(matchChat('Same ', ['Same', 'Same '], known), undefined);
  // Only one such tab left: the spaces do not matter
  assert.equal(matchChat('Same ', ['Same ', 'Different'], known), 'a');
});

test('what an MCP session shows belongs to its chat; an unknown owner is shown only while connected', () => {
  assert.equal(inChat({ claudeSessionId: 'a', connected: false }, 'a'), true);
  assert.equal(inChat({ claudeSessionId: 'b', connected: true }, 'a'), false);
  assert.equal(inChat({ connected: true }, 'a'), true);
  assert.equal(inChat({ connected: false }, 'a'), false);
  // A view of one chat's own shows that chat alone
  assert.equal(inChat({ connected: true }, 'a', true), false);
  assert.equal(inChat({ claudeSessionId: 'a', connected: true }, 'a', true), true);
});

test('titles come from the transcript: custom wins, the latest wins, and only added lines are read', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'side-panel-titles-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'projects', 'p');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'abc.jsonl');
  const line = (record) => `${JSON.stringify(record)}\n`;
  const reader = new Titles(home);
  assert.equal(reader.title('abc', 0), undefined);
  // Larger than the part that is read, with an old title before it
  // (custom wins over any ai title, so reading the whole file again would give 'Old')
  fs.writeFileSync(file, line({ type: 'custom-title', customTitle: 'Old' }) + line({ type: 'user', text: 'x'.repeat(2 << 20) }) + line({ type: 'ai-title', aiTitle: 'First' }));
  assert.equal(reader.title('abc', 10_000), 'First'); // Found without a hook, by looking in the project folders
  fs.appendFileSync(file, line({ type: 'custom-title', customTitle: 'Mine' }) + line({ type: 'ai-title', aiTitle: 'Second' }));
  assert.equal(reader.title('abc'), 'Mine');
  fs.appendFileSync(file, '{"type":"custom-title","customTitle":"Ren'); // Still being written
  assert.equal(reader.title('abc'), 'Mine');
  fs.appendFileSync(file, 'amed"}\n');
  assert.equal(reader.title('abc'), 'Renamed');
  fs.writeFileSync(file, line({ type: 'ai-title', aiTitle: 'Fresh' })); // The file was rewritten, shorter than what was read
  assert.equal(reader.title('abc'), 'Fresh');
});

test('a transcript path from a hook is used only when the file is named after the session', (t) => {
  const reader = new Titles(path.join(os.tmpdir(), 'no-such-config'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'side-panel-titles-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  const file = path.join(other, 'abc.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'ai-title', aiTitle: 'Told' })}\n`);
  reader.note('zzz', file);
  assert.equal(reader.title('zzz'), undefined);
  reader.note('abc', file);
  assert.equal(reader.title('abc'), 'Told');
});

test('sessions that know their Claude session id are paired by it, never by folder or time', () => {
  const NOW = 10_000_000;
  const mcp = (id, claudeSessionId, startedAt = 1, connected = true) => ({ id, claudeSessionId, cwd: 'C:/p', startedAt, connected });
  const hook = (session) => ({ session, cwd: 'C:/p', startedAt: 1, updatedAt: NOW });
  const pair = (sessions, activity) => pairSessions(sessions, activity, NOW);
  assert.deepEqual(pair([mcp('m1', 'a'), mcp('m2', 'b')], [hook('b'), hook('a')]), { a: 'm1', b: 'm2' });
  // Its id fits no hook session: it is not given another one, although the folder and time fit
  assert.deepEqual(pair([mcp('m1', 'a')], [hook('b')]), {});
  // The finished one from before a reload does not take it
  assert.deepEqual(pair([mcp('old', 'a', 1, false), mcp('m1', 'a', 2)], [hook('a')]), { a: 'm1' });
  // A server from before the id was sent is still paired by folder, with what is left
  assert.deepEqual(pair([mcp('m1', 'a'), { id: 'legacy', cwd: 'C:/p', startedAt: 1, connected: true }], [hook('a'), hook('c')]), { a: 'm1', c: 'legacy' });
});

test('a missing transcript is looked for less and less often, and forgotten sessions are dropped', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'side-panel-titles-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'projects', 'p');
  fs.mkdirSync(dir, { recursive: true });
  const reader = new Titles(home);
  assert.equal(reader.title('abc', 0), undefined);
  assert.equal(reader.title('abc', 5000), undefined); // Looked again; the next wait is 10 s
  fs.writeFileSync(path.join(dir, 'abc.jsonl'), `${JSON.stringify({ type: 'ai-title', aiTitle: 'Late' })}\n`);
  assert.equal(reader.title('abc', 14_999), undefined);
  assert.equal(reader.title('abc', 15_000), 'Late');
  assert.equal(reader.title('def', 0), undefined);
  for (let now = 0; now < 3_600_000; now += 1000) reader.title('def', now); // The wait stops growing at 5 minutes
  fs.writeFileSync(path.join(dir, 'def.jsonl'), `${JSON.stringify({ type: 'ai-title', aiTitle: 'Capped' })}\n`);
  assert.equal(reader.title('def', 3_600_000 + 300_000), 'Capped');
  reader.keep(new Set(['def']));
  fs.rmSync(path.join(dir, 'abc.jsonl'));
  assert.equal(reader.title('abc', 0), undefined); // Forgotten: nothing kept in memory
});

test('two servers claiming the same session id are not paired, and the folder rule does not hand it on', () => {
  const NOW = 10_000_000;
  const mcp = (id, claudeSessionId) => ({ id, claudeSessionId, cwd: 'C:/p', startedAt: 1, connected: true });
  const hook = { session: 'a', cwd: 'C:/p', startedAt: 1, updatedAt: NOW };
  assert.deepEqual(pairSessions([mcp('m1', 'a'), mcp('m2', 'a'), mcp('legacy')], [hook], NOW), {});
});

test('hook events carry the Claude Code process and the transcript path', (t) => {
  const before = process.env.CLAUDE_PID;
  t.after(() => (before === undefined ? delete process.env.CLAUDE_PID : (process.env.CLAUDE_PID = before)));
  process.env.CLAUDE_PID = '4321';
  const event = toActivity({ session_id: 's', hook_event_name: 'UserPromptSubmit', transcript_path: 'C:/x/s.jsonl' });
  assert.equal(event.pid, 4321);
  assert.equal(event.transcript, 'C:/x/s.jsonl');
  delete process.env.CLAUDE_PID;
  assert.equal('pid' in toActivity({ session_id: 's', hook_event_name: 'UserPromptSubmit' }), false);
});

test('two windows with the same folder: the one that started this Claude comes first', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-side-panel-'));
  const before = { home: process.env.CLAUDE_SIDE_PANEL_HOME, mine: process.env.CLAUDE_SIDE_PANEL_INSTANCE };
  try {
    process.env.CLAUDE_SIDE_PANEL_HOME = dir;
    fs.mkdirSync(path.join(dir, 'instances'));
    const work = path.join(dir, 'work');
    fs.mkdirSync(work);
    for (const [pid, port] of [[process.pid, 1001], [process.ppid, 1002]]) {
      fs.writeFileSync(path.join(dir, 'instances', `${pid}.json`), JSON.stringify({ pid, port, token: 't', workspaceFolders: [work] }));
    }
    delete process.env.CLAUDE_SIDE_PANEL_INSTANCE;
    assert.equal(findInstances(work, true).length, 2);
    assert.deepEqual(findInstances(work, false), []); // Started outside VS Code: no window, even with the folder open
    process.env.CLAUDE_SIDE_PANEL_INSTANCE = String(process.ppid);
    const [first, second] = findInstances(work, true);
    assert.equal(first.instance.port, 1002);
    assert.ok(first.mine && !second.mine);
    process.env.CLAUDE_SIDE_PANEL_INSTANCE = '1'; // A window that is gone: nothing changes
    assert.ok(findInstances(work, true).every((m) => !m.mine));
  } finally {
    for (const [key, value] of [['CLAUDE_SIDE_PANEL_HOME', before.home], ['CLAUDE_SIDE_PANEL_INSTANCE', before.mine]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('ancestors are followed nearest first and cut at cycles, gaps and the limit', () => {
  const table = new Map([[5, 4], [4, 3], [3, 2], [2, 1], [1, 0]]);
  assert.deepEqual(ancestorsOf(5, (p) => table.get(p)), [4, 3, 2, 1]);
  assert.deepEqual(ancestorsOf(5, (p) => table.get(p), 2), [4, 3]);
  assert.deepEqual(ancestorsOf(9, (p) => table.get(p)), []);
  assert.deepEqual(ancestorsOf(1, (p) => ({ 1: 2, 2: 3, 3: 1 })[p]), [2, 3]); // a cycle ends at the first repeat
});

/** Runs `body` with a data folder of its own, two stand-in processes (our children) and a window file for each name given */
async function withOwners(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-side-panel-'));
  const before = { home: process.env.CLAUDE_SIDE_PANEL_HOME, mine: process.env.CLAUDE_SIDE_PANEL_INSTANCE };
  const idle = () => spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { stdio: 'ignore' });
  const claude = idle(); // A stand-in for the Claude process
  const wrapper = idle(); // A stand-in for a shell or launcher between Claude and the window
  const work = path.join(dir, 'work');
  const register = (pid, port = 1) => fs.writeFileSync(path.join(dir, 'instances', `${pid}.json`), JSON.stringify({ pid, port, token: 't', workspaceFolders: [work] }));
  try {
    process.env.CLAUDE_SIDE_PANEL_HOME = dir;
    delete process.env.CLAUDE_SIDE_PANEL_INSTANCE;
    fs.mkdirSync(path.join(dir, 'instances'), { recursive: true });
    fs.mkdirSync(work);
    await body({ dir, work, claude: claude.pid, wrapper: wrapper.pid, register });
  } finally {
    claude.kill();
    wrapper.kill();
    for (const [key, value] of [['CLAUDE_SIDE_PANEL_HOME', before.home], ['CLAUDE_SIDE_PANEL_INSTANCE', before.mine]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/** A process listing made of what we say: pid -> parent pid */
const listing = (pairs) => async () => (pid) => new Map(pairs).get(pid);

test('the window above Claude is found, remembered, and a window that registers late is still found', () =>
  withOwners(async ({ work, claude, wrapper, register }) => {
    register(wrapper, 1002); // Alive, but not above Claude
    assert.equal(cachedOwner(claude), undefined);
    assert.equal(await resolveOwner(claude, listing([[claude, process.pid]])), true);
    assert.equal(cachedOwner(claude), undefined); // Our window has not registered yet: nothing to pick, and no lookup is lost
    register(process.pid, 1001);
    assert.equal(cachedOwner(claude), process.pid); // Found now without another process listing
    const [first, second] = findInstances(work, true, claude);
    assert.equal(first.instance.port, 1001);
    assert.ok(first.mine && !second.mine);
    // What was found for a process is forgotten when its MCP server starts again (the pid may be another process by then)
    forgetOwner(claude);
    assert.equal(cachedOwner(claude), undefined);
  }));

test('a launcher between Claude and the window is found under its own pid too', () =>
  withOwners(async ({ claude, wrapper, register }) => {
    register(process.pid);
    await resolveOwner(claude, listing([[claude, wrapper], [wrapper, process.pid]]));
    assert.equal(cachedOwner(claude), process.pid);
    assert.equal(cachedOwner(wrapper), process.pid); // The hook may know the pid of the launcher, the server that of Claude
  }));

test('a process with no window above it is remembered as such, so the hook does not look again', () =>
  withOwners(async ({ claude, register }) => {
    register(process.pid);
    assert.equal(hasOwnerEntry(claude), false);
    assert.equal(await resolveOwner(claude, listing([[claude, 99999999]])), true); // A terminal: the chain ends at a shared process
    assert.equal(cachedOwner(claude), undefined);
    assert.equal(hasOwnerEntry(claude), true);
    for (const bad of [0, -1, NaN, 1.5, undefined]) assert.equal(hasOwnerEntry(bad), false);
  }));

test('a lookup that failed is reported, and two callers share one lookup', () =>
  withOwners(async ({ claude, register }) => {
    register(process.pid);
    assert.equal(await resolveOwner(claude, async () => undefined), false); // The processes could not be listed: try again later
    assert.equal(hasOwnerEntry(claude), false);
    let calls = 0;
    const slow = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 150));
      return (pid) => (pid === claude ? process.pid : undefined);
    };
    assert.deepEqual(await Promise.all([resolveOwner(claude, slow), resolveOwner(claude, slow)]), [true, true]);
    assert.equal(calls, 1);
    assert.equal(cachedOwner(claude), process.pid);
  }));

test('a stale lock does not hold up a lookup, and what was remembered for dead processes is swept', () =>
  withOwners(async ({ dir, claude, register }) => {
    register(process.pid);
    const owners = path.join(dir, 'owners');
    fs.mkdirSync(owners, { recursive: true });
    const lock = path.join(owners, `${claude}.lock`);
    fs.writeFileSync(lock, '1');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    fs.writeFileSync(path.join(owners, '2147483000.json'), JSON.stringify({ chain: [process.pid] })); // A pid that does not exist
    const started = Date.now();
    assert.equal(await resolveOwner(claude, listing([[claude, process.pid]])), true);
    assert.ok(Date.now() - started < 3000, 'did not wait for the lock');
    assert.equal(fs.existsSync(path.join(owners, '2147483000.json')), false);
    assert.equal(cachedOwner(claude), process.pid);
    assert.equal(fs.existsSync(lock), false);
  }));

test('with the real process listing, the test process is found above its child', (t) =>
  withOwners(async ({ claude, register }) => {
    register(process.pid);
    if (!(await resolveOwner(claude))) return t.skip('the process listing is not available here'); // PowerShell or ps can be slow or missing
    assert.equal(cachedOwner(claude), process.pid);
  }));

test('inside VS Code is told by any of four variables, and not by an empty or wrong one', () => {
  const names = ['TERM_PROGRAM', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_SIDE_PANEL_INSTANCE', 'VSCODE_IPC_HOOK_CLI'];
  const before = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  const only = (name, value) => {
    for (const n of names) delete process.env[n];
    if (name) process.env[name] = value;
    return isInsideVSCode();
  };
  try {
    assert.equal(only(), false);
    assert.equal(only('TERM_PROGRAM', 'vscode'), true);
    assert.equal(only('TERM_PROGRAM', 'tmux'), false); // tmux replaces it: the other variables are what is left
    assert.equal(only('CLAUDE_CODE_ENTRYPOINT', 'claude-vscode'), true);
    assert.equal(only('CLAUDE_CODE_ENTRYPOINT', 'cli'), false);
    assert.equal(only('CLAUDE_SIDE_PANEL_INSTANCE', '4242'), true);
    for (const bad of ['0', 'abc', '']) assert.equal(only('CLAUDE_SIDE_PANEL_INSTANCE', bad), false);
    assert.equal(only('VSCODE_IPC_HOOK_CLI', '/tmp/x.sock'), true);
  } finally {
    for (const n of names) if (before[n] === undefined) delete process.env[n]; else process.env[n] = before[n];
  }
});

test('a file the user made read-only is not replaced, and a replaced file keeps its content intact', () => {
  const { writeAtomic } = require('../dist/files.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-side-panel-'));
  try {
    const file = path.join(dir, 'settings.json');
    writeAtomic(file, '{"a":1}', 0o600);
    writeAtomic(file, '{"a":2}');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"a":2}');
    fs.chmodSync(file, 0o444);
    assert.throws(() => writeAtomic(file, '{"a":3}'), /read-only/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"a":2}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('history: a window that picked up another window\'s entry takes its later changes, not writes the old copy back', () => {
  const { History } = require('../dist/history.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-side-panel-history-'));
  try {
    const a = new History(dir);
    const b = new History(dir);
    const session = { id: 's', tasks: [], panes: [], notes: [], questions: [{ id: 'q1', text: 'q?', options: [], multiple: false }], connected: true };
    b.record([session]);
    b.flush();
    a.nameChats([{ id: 'c', title: 'one' }]); // Any change, so that A writes
    a.flush(); // A picks up B's question
    b.answered('q1', { text: 'yes' });
    b.flush();
    a.nameChats([{ id: 'c', title: 'two' }]);
    a.flush(); // A writes again: B's answer must survive
    const question = new History(dir).list().find((e) => e.kind === 'question');
    assert.deepEqual(question?.answer, { text: 'yes' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
