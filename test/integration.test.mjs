import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

const require = createRequire(import.meta.url);
const { Bridge } = require('../dist/bridge.js');
const registration = require('../dist/registration.js');
const serverJs = path.resolve(import.meta.dirname, '../dist/server.js');

let home, project, cleanups, configDirBefore;

beforeEach(() => {
  configDirBefore = process.env.CLAUDE_CONFIG_DIR; // Tests set it; this machine's own value comes back afterwards
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-side-panel-'));
  project = path.join(home, 'project');
  fs.mkdirSync(project);
  process.env.CLAUDE_SIDE_PANEL_HOME = path.join(home, 'data');
  cleanups = [];
});

afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  if (configDirBefore === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = configDirBefore;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function startBridge(folders = [project]) {
  const b = { sessions: [], seen: false }; // seen: this window was shown a session at some time, even one that is gone again
  b.bridge = new Bridge((s) => {
    b.sessions = structuredClone(s);
    if (s.length > 0) b.seen = true;
  });
  await b.bridge.start(folders);
  b.stop = () => { b.bridge.dispose(); b.stop = () => {}; };
  cleanups.push(() => b.stop());
  return b;
}

/** What a hook is started with: inside VS Code, with none of this machine's own Claude variables leaking in */
const hookEnv = () => ({ ...process.env, TERM_PROGRAM: 'vscode', CLAUDE_PID: '', CLAUDE_SIDE_PANEL_INSTANCE: '', CLAUDE_CODE_ENTRYPOINT: '', VSCODE_IPC_HOOK_CLI: '', CLAUDE_PROJECT_DIR: project });

async function startClient(cwd = project, env = {}) {
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverJs],
    // CLAUDE_CONFIG_DIR: not this machine's own ~/.claude (a side-panel-instructions.md there would change what the server says)
    env: { CLAUDE_SIDE_PANEL_HOME: process.env.CLAUDE_SIDE_PANEL_HOME, CLAUDE_CONFIG_DIR: path.join(home, 'no-config'), CLAUDE_PROJECT_DIR: cwd, TERM_PROGRAM: 'vscode', ...env },
  });
  await client.connect(transport);
  cleanups.push(() => client.close());
  return client;
}

async function until(condition, ms = 6000) {
  const end = Date.now() + ms;
  while (!condition()) {
    assert.ok(Date.now() < end, 'timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const call = async (client, name, args) => {
  const r = await client.callTool({ name, arguments: args });
  return { text: r.content[0].text, isError: !!r.isError };
};

test('when the extension is enabled, instructions and tools are passed on and progress arrives', async () => {
  const b = await startBridge();
  const client = await startClient(path.join(project));
  assert.match(client.getInstructions(), /progress_start/);
  assert.match(client.getInstructions(), /single step/i);
  assert.match(client.getInstructions(), /subagent/i);
  assert.match(client.getInstructions(), /Answer to your earlier question/);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 5);
  // The rule is repeated in each progress tool so it survives [replace] and is seen at the moment of the call
  for (const tool of tools.filter((t) => t.name.startsWith('progress_'))) {
    assert.match(tool.description, /subagent/i);
    assert.match(tool.description, /id your parent gave you/);
    assert.doesNotMatch(tool.description, /never call|main agent only/i);
  }
  // Subagent progress policy: the parent assigns a unique id per subagent; without one, no progress calls
  assert.match(client.getInstructions(), /starts with "sub-", for example "sub-tests"/);
  assert.match(client.getInstructions(), /finish it yourself with that id/);
  assert.match(client.getInstructions(), /unique id your parent gave you/);
  assert.match(client.getInstructions(), /without one you must not call them/);
  assert.match(client.getInstructions(), /Do not call the Side Panel progress tools/);
  assert.doesNotMatch(client.getInstructions(), /never call progress_start|main agent only/i);
  assert.match(client.getInstructions(), /a subagent or fork always passes the id it was given/);
  assert.doesNotMatch(client.getInstructions(), /Otherwise leave id out/);
  assert.match(client.getInstructions(), /at most 4 subagents running at once/);
  assert.doesNotMatch(client.getInstructions(), /"failed" if you fail\)\."/); // No nested double quotes in the quoted prompt
  for (const tool of tools.filter((t) => t.name.startsWith('progress_'))) {
    assert.match(tool.inputSchema.properties.id.description, /Subagent or fork: always the id your parent gave you/);
  }
  const describe = (name) => tools.find((t) => t.name === name).description;
  assert.match(describe('show_html'), /at most 10 tabs/);
  assert.match(describe('ask_user'), /do not ask again/);

  await call(client, 'progress_start', { title: '移行', steps: ['a', 'b', 'c'] });
  await call(client, 'progress_update', { done: 1, note: 'b を処理中' });
  await until(() => b.sessions[0]?.tasks[0]?.done === 1);
  assert.equal(b.sessions[0].tasks[0].total, 3);
  assert.equal(b.sessions[0].tasks[0].note, 'b を処理中');

  await call(client, 'progress_finish', { status: 'done' });
  await until(() => b.sessions[0].tasks[0].state === 'done');
  assert.equal(b.sessions[0].tasks[0].done, 3);
});

test('user-written instructions are appended after the built-in ones, or replace them when marked', async () => {
  await startBridge();
  const config = path.join(home, 'config');
  fs.mkdirSync(config);
  const file = path.join(config, 'side-panel-instructions.md');
  const instructions = async () => (await startClient(project, { CLAUDE_CONFIG_DIR: config })).getInstructions();
  fs.writeFileSync(file, '<!-- 説明 -->\n\n<!--\n組み込み progress_start\n-->\n');
  const builtIn = await instructions();
  assert.match(builtIn, /progress_start/);
  assert.ok(!builtIn.includes('説明')); // Comments alone leave the built-in instructions as they are
  fs.writeFileSync(file, '\uFEFF<!-- 説明 -->\n図は頼んだときだけ出す\n');
  const added = await instructions();
  assert.ok(added.startsWith(builtIn) && added.endsWith('図は頼んだときだけ出す'));
  fs.writeFileSync(file, '<!-- メモ -->\n[replace]\n進捗だけ使う\n<!-- メモ -->');
  assert.equal(await instructions(), '進捗だけ使う');
});

test('passes nothing when there is no extension or only a window for another folder', async () => {
  const other = path.join(home, 'project-other');
  fs.mkdirSync(other);
  await startBridge([other]);
  const client = await startClient();
  assert.equal(client.getInstructions(), undefined);
  assert.equal((await client.listTools()).tools.length, 0);
});

test('tools appear when VS Code is opened later', async () => {
  const client = await startClient();
  let notified = false;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { notified = true; });
  await startBridge();
  await until(() => notified);
  assert.equal((await client.listTools()).tools.length, 5);
});

test('the view is restored after the window reloads', async () => {
  const first = await startBridge();
  const client = await startClient();
  await call(client, 'progress_start', { title: 't', total: 10 });
  await call(client, 'progress_update', { done: 4 });
  first.stop();
  const second = await startBridge();
  await until(() => second.sessions[0]?.tasks[0]?.done === 4);
});

test('when a session ends it is treated as disconnected, and its content is kept', async () => {
  const b = await startBridge();
  const client = await startClient();
  await call(client, 'progress_start', { title: 't', total: 2 });
  await until(() => b.sessions[0]?.connected);
  await client.close();
  await until(() => b.sessions[0].connected === false);
  assert.equal(b.sessions[0].tasks[0].state, 'running');
});

test('shows and replaces HTML, and pages the user closed do not come back', async () => {
  const b = await startBridge();
  const client = await startClient();
  await call(client, 'show_html', { id: 'x', title: 'X', html: '<p>1</p>' });
  await call(client, 'show_html', { id: 'x', title: 'X', html: '<p>2</p>' });
  await call(client, 'progress_start', { title: 't', total: 2 });
  await until(() => b.sessions[0]?.tasks[0]);
  assert.deepEqual(b.sessions[0].panes, [{ id: 'x', title: 'X', html: '<p>2</p>' }]);

  b.bridge.dismiss(b.sessions[0].id, { paneId: 'x' });
  await new Promise((r) => setTimeout(r, 100));
  await call(client, 'progress_update', { done: 1 });
  await until(() => b.sessions[0].tasks[0].done === 1);
  assert.deepEqual(b.sessions[0].panes, []);
});

test('a question waits for the answer and returns the choices, free text, or page value', async () => {
  const b = await startBridge();
  const client = await startClient();
  const asked = async () => { await until(() => b.sessions[0]?.questions.length); return b.sessions[0]; };
  const reply = async (answer) => { const s = await asked(); b.bridge.answer(s.id, s.questions[0].id, answer); };

  const choice = call(client, 'ask_user', { question: 'どれ？', options: [{ label: 'A' }, { label: 'B', description: 'b' }] });
  assert.deepEqual((await asked()).questions[0].options.map((o) => o.label), ['A', 'B']);
  await reply({ choices: ['B', '無い選択肢'], text: '補足' });
  assert.equal((await choice).text, 'The user chose: "B"\nThe user wrote: 補足');
  assert.equal(b.sessions[0].questions.length, 0);

  assert.ok((await call(client, 'ask_user', { question: 'q', page_id: 'x' })).isError); // A page that was never shown
  await call(client, 'show_html', { id: 'x', title: 'X', html: 'x' });
  const onPage = call(client, 'ask_user', { question: '行は？', page_id: 'x' });
  await reply({ page: { rows: [1, 3] } });
  assert.equal((await onPage).text, 'The user answered on the page: {"rows":[1,3]}');

  const closed = call(client, 'ask_user', { question: 'q' });
  await reply({ page: 'ページに結び付かない質問には、ページから答えられない' });
  assert.equal(b.sessions[0].questions.length, 1);
  await reply({ closed: true });
  assert.match((await closed).text, /closed the question/);
});

test('a question whose wait was cut short stays open, its answer comes with the next tool result, and it can still be answered after a reload', async () => {
  const first = await startBridge();
  const client = await startClient();
  const abort = new AbortController();
  const aborted = client.callTool({ name: 'ask_user', arguments: { question: 'Q1' } }, undefined, { signal: abort.signal });
  await until(() => first.sessions[0]?.questions.length);
  abort.abort();
  await assert.rejects(aborted);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(first.sessions[0].questions.length, 1);
  first.stop();

  const second = await startBridge();
  await until(() => second.sessions[0]?.questions.length);
  second.bridge.answer(second.sessions[0].id, second.sessions[0].questions[0].id, { text: 'はい' });
  let text = '';
  for (let i = 0; i < 100 && !text.includes('Answer to'); i++) { // The answer travels to the server meanwhile
    ({ text } = await call(client, 'progress_start', { title: 't', total: 2 }));
    if (!text.includes('Answer to')) await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(text, '0/2\n\nAnswer to your earlier question "Q1": The user wrote: はい');
  assert.equal((await call(client, 'progress_update', { done: 1 })).text, '1/2'); // Passed on only once
});

test('a short message rides on the next tool result, and the pane is told it was delivered', async () => {
  const b = await startBridge();
  const client = await startClient();
  await call(client, 'progress_start', { title: 't', total: 2 });
  await until(() => b.sessions[0]?.tasks.length);
  b.bridge.note(b.sessions[0].id, ' テストは飛ばして ');
  await until(() => b.sessions[0].notes[0]?.delivered === false);
  assert.match((await call(client, 'progress_update', { done: 1 })).text, /^1\/2\n\nThe user typed this message .*: テストは飛ばして\n\(Sent from the pane while you work: .*say in your reply that you got it\.\)$/);
  await until(() => b.sessions[0].notes[0].delivered);
});

test('separate ids show several progress bars side by side', async () => {
  const b = await startBridge();
  const client = await startClient();
  await call(client, 'progress_start', { title: 'A', total: 2 });
  await call(client, 'progress_start', { title: 'B', total: 3, id: 'b' });
  await call(client, 'progress_update', { done: 2, id: 'b' });
  await call(client, 'progress_finish', { status: 'done' });
  await until(() => b.sessions[0]?.tasks[0]?.state === 'done');
  assert.deepEqual(b.sessions[0].tasks.map((t) => [t.title, t.done, t.state]), [['A', 2, 'done'], ['B', 2, 'running']]);
  b.bridge.dismiss(b.sessions[0].id, { taskId: 'main' });
  assert.deepEqual(b.sessions[0].tasks.map((t) => t.title), ['B']);
  for (const id of ['c', 'd', 'e', 'f']) await call(client, 'progress_start', { title: id, total: 1, id });
  const full = await call(client, 'progress_start', { title: 'g', total: 1, id: 'g' });
  assert.ok(full.isError);
  assert.match(full.text, /subagent or fork, continue without the progress tools/);
});

test('only HTML and images in the project or temp folder can be shown by path', async () => {
  const b = await startBridge();
  const client = await startClient();
  fs.writeFileSync(path.join(project, 'a.html'), '<p>file</p>');
  fs.writeFileSync(path.join(project, 'a.svg'), '<svg/>');
  fs.writeFileSync(path.join(project, 'a.txt'), 'x');
  const show = (file) => call(client, 'show_html', { id: 'f', title: 'F', path: file });
  assert.equal((await show('a.html')).text, 'shown in new tab "F"; name it in your chat reply');
  await until(() => b.sessions[0]?.panes[0]?.html === '<p>file</p>');
  assert.equal((await show(path.join(project, 'a.svg'))).text, 'updated tab "F"'); // Replacing a page needs no new pointer in the chat
  await until(() => b.sessions[0].panes[0].html.includes('data:image/svg+xml;base64,PHN2Zy8+'));
  assert.ok((await show('a.txt')).isError);
  assert.ok((await show('none.html')).isError);
  assert.match((await show(path.join(os.homedir(), 'x.html'))).text, /must be in the project/);
  fs.mkdirSync(path.join(project, 'd.html'));
  assert.match((await show('d.html')).text, /regular file/); // Not a folder (nor a named pipe, which would block the server)
});

test('invalid input is returned as an error', async () => {
  await startBridge();
  const client = await startClient();
  assert.ok((await call(client, 'progress_update', { done: 1 })).isError);
  assert.ok((await call(client, 'progress_start', { title: 't' })).isError);
  assert.ok((await call(client, 'progress_start', { title: 't', total: 0 })).isError);
  await call(client, 'progress_start', { title: 't', total: 3 });
  assert.equal((await call(client, 'progress_update', { done: 99 })).text, '3/3');
  // An id is kept and sent to the window: 200 characters are allowed, more are not
  const long = 'x'.repeat(201);
  for (const [tool, args] of [['progress_start', { title: 't', total: 1, id: long }], ['show_html', { id: long, title: 't', html: 'x' }], ['ask_user', { question: 'q', page_id: long }]]) {
    const refused = await call(client, tool, args);
    assert.ok(refused.isError && /at most 200 characters/.test(refused.text), `${tool}: ${refused.text}`);
  }
  assert.ok(!(await call(client, 'progress_start', { title: 't', total: 1, id: 'x'.repeat(200) })).isError);
});

test('a Claude started outside VS Code gets no tools, even in a folder a window has open', async () => {
  const b = await startBridge();
  const client = await startClient(project, { TERM_PROGRAM: '' });
  assert.deepEqual((await client.listTools()).tools, []);
  assert.equal(client.getInstructions(), undefined);
  assert.deepEqual(b.sessions, []);
});

test('the hook of a Claude started outside VS Code does not even connect to a window that has its folder open', async () => {
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  fs.mkdirSync(dir, { recursive: true });
  let connections = 0;
  const fake = net.createServer((socket) => { connections++; socket.on('error', () => {}); socket.destroy(); });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const file = path.join(dir, `${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port: fake.address().port, token: 't', workspaceFolders: [project] }));
  try {
    const outside = { ...hookEnv(), TERM_PROGRAM: '' };
    for (const env of [outside, { ...outside, TERM_PROGRAM: 'vscode' }]) {
      const hook = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/hook.js')], { env });
      hook.stdin.end(JSON.stringify({ session_id: 's', cwd: project, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'x' } }));
      await once(hook, 'exit');
      if (env === outside) assert.equal(connections, 0);
    }
    assert.ok(connections > 0); // Inside VS Code the same hook does connect, so the check above means something
  } finally {
    fake.close();
    fs.rmSync(file, { force: true });
  }
});

test('a connection that has not proved the token may not send a long line, nor wait long, and not many may wait', async () => {
  const b = await startBridge();
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  const { port } = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  const closed = (socket) => new Promise((r) => socket.on('close', r));
  const long = net.connect(port, '127.0.0.1');
  long.on('error', () => {});
  const started = Date.now();
  long.write('x'.repeat(10_000)); // No newline: cut off at once, not after 16 MB (and not by the 2 second timer)
  await closed(long);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  // Only a few connections that say nothing may be open at once
  const quiet = Array.from({ length: 20 }, () => net.connect(port, '127.0.0.1').on('error', () => {}));
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(quiet.filter((q) => q.destroyed).length >= 4, 'the sockets over the limit were refused');
  // ... and those that keep quiet are cut off after a short time
  await Promise.all(quiet.map((q) => (q.destroyed ? undefined : closed(q))));
  // Cut-off connections are no longer counted: a real server gets in and shows its progress
  const client = await startClient();
  await call(client, 'progress_start', { title: 'after the flood', total: 1 });
  await until(() => b.sessions.some((x) => x.tasks.length > 0));
});

test('the hook goes on to the next window when the first one does not answer', async () => {
  const events = [];
  const bridge = new Bridge(() => {}, (e) => events.push(e));
  await bridge.start([home]); // A parent folder of the project: it ranks after a window that has the project itself open
  cleanups.push(() => bridge.dispose());
  // A window file left behind by a window that is gone: a live pid (the test's parent) whose port takes a connection and says nothing
  let tried = 0;
  const dead = net.createServer((socket) => { tried++; socket.on('error', () => {}); socket.destroy(); });
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  cleanups.push(() => dead.close());
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  fs.writeFileSync(path.join(dir, `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, port: dead.address().port, token: 't', workspaceFolders: [project] }));
  const hook = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/hook.js')], { env: hookEnv() });
  hook.stdin.end(JSON.stringify({ session_id: 's', cwd: project, hook_event_name: 'UserPromptSubmit' }));
  await once(hook, 'exit');
  await until(() => events.length > 0);
  assert.equal(events[0].kind, 'prompt');
  assert.ok(tried > 0, 'the stale window was tried first');
});

test('the hook goes on to the next window when the first one does not answer - also when it holds the connection open', async () => {
  const events = [];
  const bridge = new Bridge(() => {}, (e) => events.push(e));
  await bridge.start([home]); // A parent folder of the project: it ranks after a window that has the project itself open
  cleanups.push(() => bridge.dispose());
  // A window file left behind by a window that is gone: a live pid (the test's parent) whose port takes a connection and says nothing
  let tried = 0;
  const dead = net.createServer((socket) => { tried++; socket.on('error', () => {}); /* holds the connection open and says nothing */ });
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  cleanups.push(() => dead.close());
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  fs.writeFileSync(path.join(dir, `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, port: dead.address().port, token: 't', workspaceFolders: [project] }));
  const hook = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/hook.js')], { env: hookEnv() });
  hook.stdin.end(JSON.stringify({ session_id: 's', cwd: project, hook_event_name: 'UserPromptSubmit' }));
  await once(hook, 'exit');
  await until(() => events.length > 0);
  assert.equal(events[0].kind, 'prompt');
  assert.ok(tried > 0, 'the stale window was tried first');
});


test('connections with the wrong token are rejected', async () => {
  const b = await startBridge();
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  const { port } = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write('{"type":"hello","token":"wrong","sessionId":"s"}\n{"type":"state","state":{"task":null,"panes":[{"id":"a","title":"a","html":"a"}]}}\n');
  await new Promise((r) => socket.on('close', r));
  // The same with a nonce and a proof made without the token, and a hook's entry
  for (const first of [`{"type":"hello","nonce":"${'1'.repeat(32)}","proof":"${'0'.repeat(64)}","sessionId":"s"}`, `{"type":"auth","nonce":"${'1'.repeat(32)}","proof":"x"}`]) {
    const other = net.connect(port, '127.0.0.1');
    other.on('error', () => {});
    let reply = '';
    other.on('data', (d) => { reply += d; });
    other.write(`${first}\n{"type":"state","state":{"panes":[{"id":"a","title":"a","html":"a"}]}}\n`);
    await new Promise((r) => other.on('close', r));
    assert.equal(reply, '');
  }
  assert.deepEqual(b.sessions, []);
});

test('a server from 0.9.3 or earlier (hello with the token itself) is still accepted, and gets a welcome without a proof', async () => {
  const b = await startBridge();
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  const { port, token } = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  cleanups.push(() => socket.destroy());
  let reply = '';
  socket.setEncoding('utf8');
  socket.on('data', (d) => { reply += d; });
  socket.write(`${JSON.stringify({ type: 'hello', token, sessionId: 'old' })}\n{"type":"state","state":{"panes":[{"id":"a","title":"a","html":"a"}]}}\n`);
  await until(() => reply.includes('\n') && b.sessions.length === 1);
  assert.deepEqual(JSON.parse(reply.split('\n')[0]), { type: 'welcome' });
  assert.equal(b.sessions[0].id, 'old');
  assert.equal(b.sessions[0].panes[0].id, 'a');
});

test('the server and the hooks talk only to a window that proves it knows the token; another program on the port gets nothing', async () => {
  const token = 'f'.repeat(48);
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  fs.mkdirSync(dir, { recursive: true });
  // Replies like a window without the token: no proof, a wrong one, or the client's own proof sent back
  for (const reply of [() => ({}), () => ({ proof: '0'.repeat(64) }), (hello) => ({ proof: hello.proof })]) {
    const received = [];
    const fake = net.createServer((socket) => {
      socket.setEncoding('utf8');
      socket.on('error', () => {});
      socket.on('data', (data) => {
        received.push(data);
        for (const line of data.split('\n').filter(Boolean)) {
          const message = JSON.parse(line);
          if (message.type === 'hello' || message.type === 'auth') socket.write(`${JSON.stringify({ type: 'welcome', ...reply(message) })}\n`);
        }
      });
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const file = path.join(dir, `${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port: fake.address().port, token, workspaceFolders: [project] }));

    const client = await startClient();
    assert.equal((await client.listTools()).tools.length, 0); // not connected
    const hook = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/hook.js')], { env: hookEnv() });
    hook.stdin.end(JSON.stringify({ session_id: 's', cwd: project, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'secret command' } }));
    await once(hook, 'exit');
    await client.close();
    fake.close();
    fs.rmSync(file);

    const all = received.join('');
    assert.match(all, /"hello"/);
    assert.match(all, /"auth"/);
    assert.ok(!all.includes(token) && !all.includes('"state"') && !all.includes('secret command'), all);
  }
});

test('adding and removing permission rules leaves other settings unchanged', () => {
  process.env.CLAUDE_CONFIG_DIR = home;
  cleanups.push(() => { delete process.env.CLAUDE_CONFIG_DIR; });
  const file = path.join(home, 'settings.json');
  const original = { model: 'opus', permissions: { allow: ['Bash(ls)'], deny: ['Read(.env)'] } };
  fs.writeFileSync(file, JSON.stringify(original));
  registration.setPermission(true);
  registration.setPermission(true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).permissions.allow, ['Bash(ls)', 'mcp__side-panel']);
  registration.setPermission(false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), original);
});

test('adding and removing the activity hooks leaves other hooks unchanged', () => {
  process.env.CLAUDE_CONFIG_DIR = home;
  cleanups.push(() => { delete process.env.CLAUDE_CONFIG_DIR; });
  const file = path.join(home, 'settings.json');
  const original = { hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'fmt' }] }], Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] } };
  fs.writeFileSync(file, JSON.stringify(original));
  registration.setHooks(true);
  registration.setHooks(true);
  const { hooks } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(hooks).sort(), ['Notification', 'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'StopFailure', 'SubagentStart', 'SubagentStop', 'UserPromptSubmit']);
  assert.equal(hooks.PostToolUse.length, 2);
  assert.equal(hooks.Stop.length, 2);
  assert.equal(hooks.Notification[0].matcher, 'permission_prompt|idle_prompt');
  assert.ok(registration.hasHooks());
  registration.setHooks(false);
  assert.ok(!registration.hasHooks() && !registration.anyHooks());
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), original);
});

test('with only part of the hooks set (older matcher layout), the status display counts as not yet set up, and setting up again replaces them', () => {
  process.env.CLAUDE_CONFIG_DIR = home;
  cleanups.push(() => { delete process.env.CLAUDE_CONFIG_DIR; });
  const file = path.join(home, 'settings.json');
  registration.setHooks(true);
  const ours = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PostToolUse[0].hooks;
  const tools = 'Edit|MultiEdit|Write|NotebookEdit|Bash|PowerShell';
  const old = { PostToolUse: [{ matcher: tools, hooks: ours }], PostToolUseFailure: [{ matcher: tools, hooks: ours }], TaskCreated: [{ hooks: ours }], TaskCompleted: [{ hooks: ours }] };
  fs.writeFileSync(file, JSON.stringify({ hooks: old }));
  assert.ok(!registration.hasHooks());
  assert.ok(registration.anyHooks());
  registration.setHooks(true);
  const { hooks } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(hooks.PostToolUse.length, 1);
  assert.equal(hooks.PostToolUse[0].matcher, undefined);
  assert.equal(hooks.TaskCreated, undefined); // The to-do hooks of the removed work log go away too
  assert.equal(hooks.TaskCompleted, undefined);
  assert.ok(registration.hasHooks());
});

test('hooks in the older form with args are replaced by the command alone, and removed when stopping', () => {
  process.env.CLAUDE_CONFIG_DIR = home;
  cleanups.push(() => { delete process.env.CLAUDE_CONFIG_DIR; });
  const file = path.join(home, 'settings.json');
  const launcher = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, process.platform === 'win32' ? 'hook.cmd' : 'hook.sh');
  const legacy = process.platform === 'win32' ? { command: 'cmd.exe', args: ['/d', '/c', launcher] } : { command: '/bin/sh', args: [launcher] };
  const other = { type: 'command', command: 'fmt' };
  const groups = (matcher) => [{ matcher, hooks: [{ type: 'command', ...legacy, async: true, timeout: 10 }] }];
  fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [...groups(), { hooks: [other] }], Stop: groups(), Notification: groups('permission_prompt|idle_prompt') } }));
  assert.ok(!registration.hasHooks()); // "Start" appears again
  assert.ok(registration.anyHooks());

  registration.setHooks(true);
  const { hooks } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const all = Object.values(hooks).flat().flatMap((g) => g.hooks);
  assert.equal(all.filter((h) => h.args).length, 0);
  assert.deepEqual(hooks.PreToolUse.map((g) => g.hooks), [[other], [{ type: 'command', command: registration.hookCommand(), async: true, timeout: 10 }]]);
  assert.equal(hooks.Stop.length, 1);
  assert.ok(registration.hasHooks());

  fs.writeFileSync(file, JSON.stringify({ hooks: { ...hooks, Stop: [...hooks.Stop, ...groups()] } })); // both forms at once
  registration.setHooks(false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { hooks: { PreToolUse: [{ hooks: [other] }] } });
});

test('on activation, hooks in the older form are replaced automatically, or removed when the folder cannot have the new form', () => {
  process.env.CLAUDE_CONFIG_DIR = home;
  cleanups.push(() => { delete process.env.CLAUDE_CONFIG_DIR; });
  const file = path.join(home, 'settings.json');
  const legacyHooks = () => {
    const launcher = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, process.platform === 'win32' ? 'hook.cmd' : 'hook.sh');
    const legacy = process.platform === 'win32' ? { command: 'cmd.exe', args: ['/d', '/c', launcher] } : { command: '/bin/sh', args: [launcher] };
    return { PreToolUse: [{ hooks: [{ type: 'command', ...legacy, async: true, timeout: 10 }] }], Stop: [{ hooks: [{ type: 'command', ...legacy }] }] };
  };
  const all = () => Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).hooks ?? {}).filter(Array.isArray).flat().flatMap((g) => g.hooks);

  fs.mkdirSync(process.env.CLAUDE_SIDE_PANEL_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'hook.cmd'), '');
  fs.writeFileSync(file, JSON.stringify({ model: 'opus', hooks: legacyHooks() }));
  assert.equal(registration.migrateHooks(), 'migrated');
  assert.equal(all().filter((h) => h.args).length, 0);
  assert.ok(all().some((h) => h.command === registration.hookCommand()));
  assert.ok(registration.hasHooks());
  assert.equal(fs.existsSync(path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'hook.cmd')), process.platform !== 'win32');
  assert.equal(registration.migrateHooks(), 'none');

  // A settings.json that cannot be updated: the old hooks stay, and nothing is thrown
  fs.writeFileSync(file, JSON.stringify({ hooks: { ...legacyHooks(), SessionStart: 'broken' } }));
  assert.equal(registration.migrateHooks(), 'failed');
  assert.equal(all().filter((h) => h.args).length, 2);

  if (process.platform === 'win32') {
    process.env.CLAUDE_SIDE_PANEL_HOME = 'C:\\Users\\a$b\\.claude-side-panel'; // the new form cannot be written for it (nothing is written there)
    fs.writeFileSync(file, JSON.stringify({ model: 'opus', hooks: legacyHooks() }));
    assert.equal(registration.migrateHooks(), 'removed');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { model: 'opus' });
  }
});

test('the hook command runs only the launcher, and folders it cannot be written for are refused', { skip: process.platform !== 'win32' }, () => {
  process.env.CLAUDE_SIDE_PANEL_HOME = 'C:\\Users\\a b&c\\.claude-side-panel';
  assert.equal(registration.hookCommand(), 'C:"/Users/a b&c/.claude-side-panel/hook"\\run');
  for (const bad of ['C:\\Users\\a$b', 'C:\\Users\\a`b', 'C:\\Users\\%USERNAME%', 'C:\\Users\\a\u201cb', '\\\\server\\share']) {
    process.env.CLAUDE_SIDE_PANEL_HOME = bad;
    assert.throws(() => registration.hookCommand(), registration.UnsupportedPathError, bad);
  }
  // Removing still works
  process.env.CLAUDE_CONFIG_DIR = home;
  cleanups.push(() => { delete process.env.CLAUDE_CONFIG_DIR; });
  fs.writeFileSync(path.join(home, 'settings.json'), '{"model":"opus"}');
  assert.throws(() => registration.setHooks(true), registration.UnsupportedPathError);
  registration.setHooks(false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')), { model: 'opus' });
});

test('VS Code and Insiders keep the runtime the other recorded while it is installed, and replace it once it is gone', () => {
  const hookJs = path.resolve(import.meta.dirname, '../dist/hook.js');
  const launcher = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, process.platform === 'win32' ? 'hookrun' : 'hook.sh');
  const other = path.join(home, 'Code - Insiders.exe');
  fs.writeFileSync(other, '');
  fs.mkdirSync(process.env.CLAUDE_SIDE_PANEL_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'runtime.json'), JSON.stringify({ runtime: other }));
  registration.installHook(hookJs);
  assert.ok(fs.readFileSync(launcher, 'utf8').includes(other));
  fs.rmSync(other);
  registration.installHook(hookJs);
  assert.ok(fs.readFileSync(launcher, 'utf8').includes(process.execPath));
  if (process.platform === 'win32') assert.ok(fs.readFileSync(path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'hook', 'run.cmd'), 'utf8').includes(process.execPath));

  // The MCP server registration: another installed runtime counts as current
  process.env.CLAUDE_CONFIG_DIR = home;
  cleanups.push(() => { delete process.env.CLAUDE_CONFIG_DIR; });
  const config = registration.serverConfig(path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'server.js'));
  const write = (command) => fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'side-panel': { ...config, command } } }));
  fs.writeFileSync(other, '');
  write(other);
  assert.equal(registration.registrationStatus(config), 'current');
  fs.rmSync(other);
  assert.equal(registration.registrationStatus(config), 'outdated');
  write(process.execPath);
  assert.equal(registration.registrationStatus(config), 'current');
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'side-panel': { ...config, command: process.execPath, args: ['elsewhere.js'] } } }));
  assert.equal(registration.registrationStatus(config), 'outdated');
});

test('an older VS Code Server of the same installation is replaced even while its files remain; desktop VS Code and Insiders are kept', (t) => {
  const hookJs = path.resolve(import.meta.dirname, '../dist/hook.js');
  const launcher = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, process.platform === 'win32' ? 'hookrun' : 'hook.sh');
  const runtimeFile = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'runtime.json');
  const exe = (...parts) => {
    const file = path.join(home, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    return file;
  };
  const execPath = process.execPath;
  t.after(() => { process.execPath = execPath; });
  process.env.CLAUDE_CONFIG_DIR = home;
  cleanups.push(() => { delete process.env.CLAUDE_CONFIG_DIR; });
  const status = (registered, current) => {
    const config = { ...registration.serverConfig('server.js'), command: current };
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'side-panel': { ...config, command: registered } } }));
    return registration.registrationStatus(config);
  };
  fs.mkdirSync(process.env.CLAUDE_SIDE_PANEL_HOME, { recursive: true });

  for (const [old, current] of [
    [exe('.vscode-server', 'cli', 'servers', 'Stable-aaa', 'server', 'node'), exe('.vscode-server', 'cli', 'servers', 'Stable-bbb', 'server', 'node')],
    [exe('.vscode-server', 'bin', 'aaa', 'node'), exe('.vscode-server', 'bin', 'bbb', 'node')],
  ]) {
    fs.writeFileSync(runtimeFile, JSON.stringify({ runtime: old }));
    process.execPath = current;
    registration.installHook(hookJs);
    assert.ok(fs.readFileSync(launcher, 'utf8').includes(current));
    assert.equal(status(old, current), 'outdated');
  }

  // VS Code Server and Insiders Server are separate installations; so are desktop VS Code and Insiders
  const pairs = [
    [exe('.vscode-server-insiders', 'cli', 'servers', 'Insiders-aaa', 'server', 'node'), exe('.vscode-server', 'cli', 'servers', 'Stable-bbb', 'server', 'node')],
    [exe('Programs', 'Microsoft VS Code Insiders', 'Code - Insiders.exe'), exe('Programs', 'Microsoft VS Code', 'Code.exe')],
  ];
  for (const [other, current] of pairs) {
    fs.writeFileSync(runtimeFile, JSON.stringify({ runtime: other }));
    process.execPath = current;
    registration.installHook(hookJs);
    assert.ok(fs.readFileSync(launcher, 'utf8').includes(other));
    assert.equal(status(other, current), 'current');
  }
});

test('uninstalling the extension restores the settings, and an upgrade does nothing', async () => {
  process.env.CLAUDE_CONFIG_DIR = home;
  cleanups.push(() => { delete process.env.CLAUDE_CONFIG_DIR; });
  const file = path.join(home, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ model: 'opus' }));
  registration.setPermission(true);
  registration.setHooks(true);
  registration.installHook(path.resolve(import.meta.dirname, '../dist/hook.js'));

  const extensions = path.join(home, 'extensions');
  const self = path.join(extensions, 'local.claude-side-panel-0.9.0');
  const next = path.join(extensions, 'local.claude-side-panel-0.9.1');
  fs.mkdirSync(path.join(self, 'dist'), { recursive: true });
  fs.mkdirSync(next);
  fs.copyFileSync(path.resolve(import.meta.dirname, '../dist/uninstall.js'), path.join(self, 'dist/uninstall.js'));
  const uninstall = async (stdio = 'inherit') => {
    const env = { ...process.env, PATH: '', HOME: home, USERPROFILE: home };
    const [code] = await once(spawn(process.execPath, ['dist/uninstall.js'], { cwd: self, env, stdio }), 'exit');
    assert.equal(code, 0);
  };
  await uninstall();
  assert.ok(registration.hasHooks());

  fs.writeFileSync(path.join(extensions, '.obsolete'), JSON.stringify({ 'local.claude-side-panel-0.9.1': true }));
  // VS Code Insiders still has Side Panel installed, even though it is not running: leave everything for it
  const insiders = path.join(home, '.vscode-insiders', 'extensions');
  fs.mkdirSync(path.join(insiders, 'local.claude-side-panel-0.9.4'), { recursive: true });
  await uninstall();
  assert.ok(registration.hasHooks());
  // ... or is running it (its window is listed in ~/.claude-side-panel/instances)
  fs.writeFileSync(path.join(insiders, '.obsolete'), JSON.stringify({ 'local.claude-side-panel-0.9.4': true }));
  const instances = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  fs.mkdirSync(instances, { recursive: true });
  fs.writeFileSync(path.join(instances, `${process.pid}.json`), JSON.stringify({ pid: process.pid, port: 1, token: 't', workspaceFolders: [] }));
  await uninstall();
  assert.ok(registration.hasHooks());
  fs.rmSync(instances, { recursive: true });

  // CLAUDE_SIDE_PANEL_HOME may name a folder that has the user's own files: only ours go
  const data = process.env.CLAUDE_SIDE_PANEL_HOME;
  fs.writeFileSync(path.join(data, 'notes.txt'), 'mine');
  fs.mkdirSync(path.join(data, 'sub'));
  fs.writeFileSync(path.join(data, 'sub', 'x'), 'mine');
  // Folders named like ours that hold the user's own files stay, with those files; ours (<pid>.json) go
  for (const name of ['instances', 'hook']) fs.mkdirSync(path.join(data, name), { recursive: true });
  fs.writeFileSync(path.join(data, 'instances', 'mine.txt'), 'mine');
  fs.writeFileSync(path.join(data, 'hook', 'mine.txt'), 'mine');
  fs.writeFileSync(path.join(data, 'instances', '1234.json'), '{}');
  await uninstall();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { model: 'opus', permissions: { allow: [] } });
  assert.deepEqual(fs.readdirSync(data).sort(), ['hook', 'instances', 'notes.txt', 'sub']);
  assert.deepEqual(fs.readdirSync(path.join(data, 'instances')), ['mine.txt']);
  assert.deepEqual(fs.readdirSync(path.join(data, 'hook')), ['mine.txt']);
  fs.rmSync(path.join(data, 'notes.txt'));
  for (const name of ['sub', 'instances', 'hook']) fs.rmSync(path.join(data, name), { recursive: true });
  fs.writeFileSync(path.join(data, 'server.js'), ''); // What is ours alone: the folder goes with it
  await uninstall();
  assert.ok(!fs.existsSync(data));

  // If Claude Code cannot be found and the registration cannot be removed, keep the server.js it points to
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'side-panel': { command: 'x' } } }));
  const server = registration.installServer(serverJs);
  await uninstall('ignore');
  assert.ok(fs.existsSync(server));
  fs.writeFileSync(path.join(home, '.claude.json'), '{"mcpServers": {"claude-pa'); // An unreadable file is not taken to mean there is no registration
  await uninstall('ignore');
  assert.ok(fs.existsSync(server));
});

/**
 * The shells that run a hook command without `args`, as Claude Code does: sh on macOS and Linux; on Windows Git Bash,
 * or PowerShell without Git Bash. cmd.exe (Node's shell: true) stands for other programs that read Claude Code's hooks.
 */
function hookShells() {
  if (process.platform !== 'win32') return [['sh', (command) => ['/bin/sh', ['-c', command], {}]]];
  const gitBash = [process.env.ProgramFiles, process.env.ProgramW6432, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
    .filter(Boolean)
    .map((dir) => path.join(dir, 'Git', 'bin', 'bash.exe'))
    .find((file) => fs.existsSync(file));
  return [
    ...(gitBash ? [['Git Bash', (command) => [gitBash, ['-c', command], {}]]] : []),
    ['PowerShell', (command) => ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {}]],
    ['cmd.exe', (command) => [command, [], { shell: true }]],
    DELAYED_CMD,
  ];
}

/**
 * cmd.exe with delayed expansion on, as the registry can set by default. Then cmd removes a ! (and a ^ on the same line)
 * from the path even inside double quotes, and no form that Git Bash and PowerShell also read literally avoids that,
 * so with a ! in the path the hook does not run there (safely: nothing else runs either).
 */
const DELAYED_CMD = ['cmd /v:on', (command) => ['cmd.exe', ['/d', '/v:on', '/s', '/c', `"${command}"`], { windowsVerbatimArguments: true }]];

/** Runs a command in whichever shell reads it from standard input: cmd.exe on Windows, and sh elsewhere */
const INJECTION = 'x" & echo injected> injected.txt & rem " $(echo injected > injected.txt)';

test('running the hooks as configured delivers events to the window, through every shell that may run them', async () => {
  // Spaces, Japanese and the characters cmd.exe and sh treat specially
  process.env.CLAUDE_SIDE_PANEL_HOME = path.join(home, "空白 と日本語 a&b a!b 50% ^c (d) it's");
  registration.installHook(path.resolve(import.meta.dirname, '../dist/hook.js'));
  const activity = [];
  const bridge = new Bridge(() => {}, (e) => activity.push(e));
  await bridge.start([project]);
  cleanups.push(() => bridge.dispose());
  const [[, primary], ...others] = hookShells();
  // The input as Claude Code sends it, with a note a shell reading standard input would run (note last, so the quotes before it pair up)
  const payload = (input) => JSON.stringify({ session_id: 's', cwd: project, ...input, note: INJECTION });
  // The canary works: a shell left reading standard input does create the file
  const control = path.join(home, 'control');
  fs.mkdirSync(control);
  const reader = process.platform === 'win32' ? ['cmd.exe', ['/d', '/q']] : ['/bin/sh', []];
  spawnSync(reader[0], reader[1], { input: `${payload({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: 'a' } })}\n`, cwd: control });
  assert.ok(fs.existsSync(path.join(control, 'injected.txt')));

  const work = path.join(home, 'work');
  fs.mkdirSync(work);
  const fire = async (input, shell = primary, runs = true) => {
    const [file, args, options] = shell(registration.hookCommand());
    const child = spawn(file, args, { ...options, cwd: work, stdio: ['pipe', 'pipe', 'pipe'], env: hookEnv() });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.stdin.end(payload(input));
    const [code] = await once(child, 'exit');
    if (runs) assert.deepEqual([code, output], [0, '']);
  };
  const file = path.join(project, 'src', '日本語.ts');
  await fire({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_use_id: 'e1', tool_input: { file_path: file } });
  await fire({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_use_id: 'e2', tool_input: { command: 'npm test', description: 'テスト' }, duration_ms: 5 });
  await fire({ hook_event_name: 'TaskCompleted', task_id: '1', task_subject: '直す' }); // The work log is gone: nothing is sent for it
  await fire({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'e3', tool_input: { file_path: file } });
  await until(() => activity.length >= 3);
  assert.deepEqual(activity.map((e) => [e.kind, e.tool, e.failed]), [['toolDone', 'Edit', undefined], ['toolDone', 'Bash', true], ['toolDone', 'Read', undefined]]);
  for (const [name, shell] of others) {
    activity.length = 0;
    const runs = name !== DELAYED_CMD[0]; // see DELAYED_CMD; the next test runs it with a path without !
    await fire({ hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: file } }, shell, runs);
    if (!runs) continue;
    await until(() => activity.length >= 1);
    assert.equal(activity[0].kind, 'toolDone', name);
  }
  assert.ok(!fs.existsSync(path.join(work, 'injected.txt')));

  // Status: count the context size and totals from the transcript. Lines from the same response count once, and subagent lines are not counted
  const transcript = path.join(home, 'transcript.jsonl');
  const usage = (id, input, output, extra = {}) => JSON.stringify({ type: 'assistant', ...extra, message: { id, usage: { input_tokens: input, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: output } } });
  fs.writeFileSync(transcript, [usage('m1', 10, 5), usage('m1', 10, 5), '{"type":"user"}', usage('x', 99999, 99999, { isSidechain: true }), usage('m2', 20, 7), 'broken'].join('\n'));
  activity.length = 0;
  await fire({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'npm test', description: 'テストを実行' } });
  await fire({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Bash を使う許可が要ります' });
  await fire({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 't2', agent_id: 'a1', tool_input: {} });
  await fire({ hook_event_name: 'Notification', notification_type: 'auth_success' }); // Not shown
  await fire({ hook_event_name: 'Stop', transcript_path: transcript });
  await until(() => activity.length >= 4);
  assert.deepEqual(activity.map((e) => [e.kind, e.session, e.tool, e.text, e.inAgent, e.usage]), [
    ['tool', 's', 'Bash', 'テストを実行', undefined, undefined],
    ['permission', 's', undefined, 'Bash を使う許可が要ります', undefined, undefined],
    ['tool', 's', 'Read', undefined, true, undefined],
    ['stop', 's', undefined, undefined, undefined, { context: 1027, input: 2030, output: 12 }],
  ]);
});

test('with delayed expansion on in cmd.exe, the hook runs for a folder without !, and a ! in the VS Code path stays literal', { skip: process.platform !== 'win32' }, async () => {
  process.env.CLAUDE_SIDE_PANEL_HOME = path.join(home, '空白 と日本語 a&b 50% ^c (d)');
  // VS Code's path, written into run.cmd, with a ! in it (a link to this Node, or a copy)
  const runtime = path.join(home, 'Visual Studio Code!', 'node.exe');
  fs.mkdirSync(path.dirname(runtime));
  try {
    fs.linkSync(process.execPath, runtime);
  } catch {
    fs.copyFileSync(process.execPath, runtime);
  }
  fs.mkdirSync(process.env.CLAUDE_SIDE_PANEL_HOME);
  fs.writeFileSync(path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'runtime.json'), JSON.stringify({ runtime }));
  registration.installHook(path.resolve(import.meta.dirname, '../dist/hook.js'));
  assert.ok(fs.readFileSync(path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'hook', 'run.cmd'), 'utf8').includes(runtime));
  const events = [];
  const bridge = new Bridge(() => {}, (e) => events.push(e));
  await bridge.start([project]);
  cleanups.push(() => bridge.dispose());
  const [file, args, options] = DELAYED_CMD[1](registration.hookCommand());
  const child = spawn(file, args, { ...options, cwd: home, stdio: ['pipe', 'pipe', 'pipe'], env: hookEnv() });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  child.stdin.end(JSON.stringify({ session_id: 's', cwd: project, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command: 'ls' } }));
  const [code] = await once(child, 'exit');
  assert.deepEqual([code, output], [0, '']);
  await until(() => events.length >= 1);
  assert.equal(events[0].tool, 'Bash');
});

test('settings.json is handled with a BOM or when empty, left alone when broken, and a link stays a link', () => {
  process.env.CLAUDE_CONFIG_DIR = path.join(home, 'config');
  cleanups.push(() => { delete process.env.CLAUDE_CONFIG_DIR; });
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR);
  const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, '\uFEFF{"model":"opus"}');
  registration.setHooks(true);
  assert.equal(read().model, 'opus');
  fs.writeFileSync(file, '\uFEFF' + fs.readFileSync(file, 'utf8'));
  assert.ok(registration.hasHooks());
  registration.setHooks(false);
  assert.deepEqual(read(), { model: 'opus' });

  fs.writeFileSync(file, '');
  registration.setPermission(true);
  assert.deepEqual(read(), { permissions: { allow: ['mcp__side-panel'] } });

  // Content that is not what Claude Code writes: the edit that would touch the broken part stops, and the file is not changed
  const permission = [() => registration.setPermission(true), () => registration.setPermission(false)];
  const hooks = [() => registration.setHooks(true), () => registration.setHooks(false)];
  const broken = [
    ['{"model": ', [...permission, ...hooks]],
    ['[]', [...permission, ...hooks]],
    ['{"permissions":{"allow":"x"}}', permission],
    ['{"permissions":"x"}', permission],
    ['{"permissions":null}', permission],
    ['{"permissions":[]}', permission],
    ['{"hooks":{"PostToolUse":{}}}', hooks],
    ['{"hooks":[]}', hooks],
    ['{"hooks":"x"}', hooks],
    ['{"hooks":null}', hooks],
  ];
  for (const [content, edits] of broken) {
    fs.writeFileSync(file, content);
    for (const edit of edits) assert.throws(edit, /settings\.json/, `${content}: ${edit}`);
    assert.equal(fs.readFileSync(file, 'utf8'), content, content);
    assert.doesNotThrow(() => [registration.hasHooks(), registration.anyHooks()], content); // Looking is safe
  }
  fs.writeFileSync(file, '{"model": ');
  assert.throws(() => registration.setHooks(false), /settings\.json/); // Does not fail silently, so nothing is left behind when the user thinks it was turned off
  assert.equal(fs.readFileSync(file, 'utf8'), '{"model": ');

  const target = path.join(home, 'dotfiles.json');
  fs.writeFileSync(target, '{}');
  fs.rmSync(file);
  try {
    fs.symlinkSync(target, file);
  } catch {
    fs.writeFileSync(file, '{}'); // On Windows, links cannot be created without permission
  }
  const isLink = fs.lstatSync(file).isSymbolicLink();
  registration.setPermission(true);
  assert.equal(fs.lstatSync(file).isSymbolicLink(), isLink);
  assert.ok(read().permissions);
  assert.deepEqual(fs.readdirSync(process.env.CLAUDE_CONFIG_DIR), ['settings.json']); // No temporary files are left behind
});

test('re-registration runs one at a time and restores the previous registration on failure', async () => {
  process.env.CLAUDE_CONFIG_DIR = home;
  // Use node itself in place of claude; a script injected before the main program runs pretends to be the CLI
  const fake = path.join(home, 'fake-claude.cjs');
  fs.writeFileSync(fake, `
    const fs = require('fs'), path = require('path');
    if (path.basename(process.argv[1] ?? '') === 'mcp') {
      const file = path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
      const [command, , , name, json] = process.argv.slice(2);
      fs.appendFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'calls.txt'), command + '\\n');
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      const servers = config.mcpServers ??= {};
      if (command === 'add-json') {
        if (servers[name] || json.includes('bad')) process.exit(1);
        servers[name] = JSON.parse(json);
      } else delete servers[name];
      fs.writeFileSync(file, JSON.stringify(config));
      if (command === 'remove' && process.env.REMOVE_FAILS) process.exit(1);
      process.exit(0);
    }`);
  process.env.NODE_OPTIONS = `--require ${JSON.stringify(fake)}`.replaceAll('\\\\', '/');
  cleanups.push(() => { delete process.env.CLAUDE_CONFIG_DIR; delete process.env.NODE_OPTIONS; });
  const file = path.join(home, '.claude.json');
  const config = (command) => ({ ...registration.serverConfig('s.js'), command });
  const registered = () => JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers['side-panel']?.command;
  const calls = () => { const f = path.join(home, 'calls.txt'); const text = fs.readFileSync(f, 'utf8'); fs.rmSync(f); return text.trim().split('\n'); };
  fs.writeFileSync(file, '{}');

  await registration.register(process.execPath, config('old'));
  calls();
  await Promise.all([1, 2, 3].map(() => registration.register(process.execPath, config('new'))));
  assert.equal(registered(), 'new');
  assert.deepEqual(calls(), ['remove', 'add-json']); // From the second one on, it is already done

  await assert.rejects(registration.register(process.execPath, config('bad')));
  assert.equal(registered(), 'new');
  process.env.REMOVE_FAILS = '1'; // Report failure after removing
  await assert.rejects(registration.register(process.execPath, config('newer')));
  delete process.env.REMOVE_FAILS;
  assert.equal(registered(), 'new');
  fs.writeFileSync(path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'register.lock'), '2147483000'); // Left over from a window that closed partway (a pid no process has, so it cannot be reused)
  const started = Date.now();
  assert.equal(await registration.settledStatus(config('new')), 'current');
  assert.ok(Date.now() - started < 3000);
  await registration.unregister(process.execPath);
  assert.equal(registered(), undefined);
  assert.ok(!fs.existsSync(path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'register.lock')));
});

test('large pages are refused by total size, and pages sent before the refusal still arrive', async () => {
  const b = await startBridge();
  const client = await startClient();
  const html = '"'.repeat(1_700_000); // Doubles in size as JSON
  const show = (id) => call(client, 'show_html', { id, title: id, html });
  assert.match((await show('a')).text, /^shown in new tab "a"/);
  assert.match((await show('b')).text, /^shown in new tab "b"/);
  assert.match((await show('c')).text, /too large in total/);
  await until(() => b.sessions[0]?.panes.length === 2);
  const asked = call(client, 'ask_user', { question: 'q' });
  await until(() => b.sessions[0].questions.length);
  b.bridge.answer(b.sessions[0].id, b.sessions[0].questions[0].id, { text: 'ok' });
  assert.equal((await asked).text, 'The user wrote: ok');
});

test('after connecting to a parent folder window, it moves to the proper window once that window is back', async () => {
  const parent = await startBridge([home]);
  const client = await startClient();
  await call(client, 'progress_start', { title: 't', total: 2 });
  await until(() => parent.sessions[0]?.tasks.length);
  const asked = call(client, 'ask_user', { question: 'q' });
  await until(() => parent.sessions[0].questions.length);

  // One process can write out only one entry, so make the parent's entry look like it belongs to another process
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  const own = path.join(dir, `${process.pid}.json`);
  fs.writeFileSync(path.join(dir, 'parent.json'), fs.readFileSync(own));
  const closer = await startBridge([project]);
  await until(() => closer.sessions[0]?.questions.length, 9000);
  assert.equal(closer.sessions[0].tasks.length, 1);
  await until(() => parent.sessions.length === 0); // Nothing stays in the original window
  closer.bridge.answer(closer.sessions[0].id, closer.sessions[0].questions[0].id, { text: 'はい' });
  assert.equal((await asked).text, 'The user wrote: はい');
});

test('does not detour to a parent folder window while the window reloads', async () => {
  const parent = await startBridge([home]);
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  fs.copyFileSync(path.join(dir, `${process.pid}.json`), path.join(dir, 'parent.json'));
  const closer = await startBridge([project]);
  const client = await startClient();
  await call(client, 'progress_start', { title: 't', total: 2 });
  await until(() => closer.sessions[0]?.tasks.length);
  closer.stop();
  await new Promise((r) => setTimeout(r, 4500));
  const reloaded = await startBridge([project]);
  await until(() => reloaded.sessions[0]?.tasks.length);
  assert.deepEqual(parent.sessions, []);
  assert.equal(parent.seen, false); // Not even for a moment: a later move would empty it again and hide the detour
});

test('connects to a project opened through a link (junction)', async () => {
  const link = path.join(home, 'link');
  fs.symlinkSync(project, link, 'junction');
  const b = await startBridge([link]);
  const client = await startClient(project);
  await call(client, 'progress_start', { title: 't', total: 2 });
  await until(() => b.sessions[0]?.tasks.length);
});

test('neither the server nor the extension crashes on a broken message', async () => {
  let brokenTried = 0;
  const broken = net.createServer((socket) => { brokenTried++; socket.on('error', () => {}); socket.write('null\nこわれた\n'); });
  await new Promise((r) => broken.listen(0, '127.0.0.1', r));
  cleanups.push(() => broken.close());
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'broken.json'), JSON.stringify({ pid: process.pid, port: broken.address().port, token: 'x', workspaceFolders: [project] }));
  const b = await startBridge([home]); // A parent folder: it ranks after the broken window, which has the project itself
  const client = await startClient();
  await call(client, 'progress_start', { title: 't', total: 2 });
  await until(() => b.sessions[0]?.tasks.length);
  assert.ok(brokenTried > 0, 'the server met the broken window first');

  const { port } = JSON.parse(fs.readFileSync(path.join(dir, `${process.pid}.json`), 'utf8'));
  for (const line of ['null', '1', '{"type":"hello"}', '{']) {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(`${line}\n`);
    await new Promise((r) => socket.on('close', r));
  }
  assert.equal((await call(client, 'progress_update', { done: 1 })).text, '1/2');
  await until(() => b.sessions[0].tasks[0].done === 1);
});

test('the server tells the window its Claude Code session id and the process that started it', async () => {
  const b = await startBridge();
  await startClient(project, { CLAUDE_CODE_SESSION_ID: 'claude-session-1' });
  await until(() => b.sessions.length > 0);
  assert.equal(b.sessions[0].claudeSessionId, 'claude-session-1');
  b.bridge.adopt({ session: 'after-clear', kind: 'start', pid: process.pid, at: Date.now() }); // This process started the server
  assert.equal(b.sessions[0].claudeSessionId, 'after-clear');
});

test('a hook overrides a server\'s session id only for the same process, in order, and never on "end"', async () => {
  const b = await startBridge();
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  const { port, token } = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  const since = 1_000_000;
  const connect = async (sessionId, claudeSessionId, claudePid) => {
    const socket = net.connect(port, '127.0.0.1');
    cleanups.push(() => socket.destroy());
    socket.write(`${JSON.stringify({ type: 'hello', token, sessionId, claudeSessionId, claudePid, since })}\n`);
    socket.write(`${JSON.stringify({ type: 'state', state: { tasks: [], panes: [], questions: [], notes: [] } })}\n`);
    await until(() => b.sessions.some((s) => s.id === sessionId));
  };
  const idOf = (id) => b.sessions.find((s) => s.id === id).claudeSessionId;
  const adopt = (session, pid, at, kind = 'prompt') => b.bridge.adopt({ session, pid, at, kind });
  // A hook of an earlier process with the same number, long before this server started
  adopt('reused', 7, since - 6000);
  await connect('one', 'env', 7);
  assert.equal(idOf('one'), 'env');
  adopt('slack', 7, since - 4000); // Just before the server started: hooks and server start at the same time
  assert.equal(idOf('one'), 'slack');
  adopt('newer', 7, since + 100);
  adopt('late', 7, since + 50); // Out of order
  assert.equal(idOf('one'), 'newer');
  adopt('slack', 7, since + 200, 'end');
  assert.equal(idOf('one'), 'newer');
});

test('a question waiting for the pane ends when every window is gone, with a note to ask in the chat', async () => {
  const b = await startBridge();
  const client = await startClient(project, { CLAUDE_SIDE_PANEL_GONE_MS: '300' });
  const asked = call(client, 'ask_user', { question: 'まだいますか？' });
  await until(() => b.sessions[0]?.questions.length);
  b.stop(); // The window closes and no other window has the folder
  assert.match((await asked).text, /pane was closed before an answer arrived/);
});

test('claude is looked for in the folders PATH names in full, not in a relative one', () => {
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const before = { path: process.env.PATH, home: process.env.HOME, profile: process.env.USERPROFILE, cwd: process.cwd() };
  try {
    fs.mkdirSync(path.join(home, 'rel'));
    fs.writeFileSync(path.join(home, 'rel', exe), '');
    fs.mkdirSync(path.join(home, 'bin'));
    process.env.HOME = process.env.USERPROFILE = home; // So a claude of this machine's own ~/.local/bin is not found
    process.chdir(home);
    process.env.PATH = 'rel';
    assert.equal(registration.findClaude(undefined), undefined);
    process.env.PATH = [path.join(home, 'bin'), path.join(home, 'rel')].join(path.delimiter);
    assert.equal(registration.findClaude(undefined), path.join(home, 'rel', exe));
    // The one bundled with the Claude Code extension comes first
    const bundled = path.join(home, 'ext', 'resources', 'native-binary');
    fs.mkdirSync(bundled, { recursive: true });
    fs.writeFileSync(path.join(bundled, exe), '');
    assert.equal(registration.findClaude(path.join(home, 'ext')), path.join(bundled, exe));
  } finally {
    process.chdir(before.cwd);
    for (const [key, value] of [['PATH', before.path], ['HOME', before.home], ['USERPROFILE', before.profile]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
