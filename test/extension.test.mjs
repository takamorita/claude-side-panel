// Runs the whole extension against a stubbed vscode API. No real VS Code is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const load = Module._load;
let vscode;
Module._load = (id, ...rest) => (id === 'vscode' ? vscode : load(id, ...rest));

let home, running, workspaceState;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-side-panel-'));
  process.env.CLAUDE_SIDE_PANEL_HOME = path.join(home, 'data');
  process.env.CLAUDE_CONFIG_DIR = home;
  running = [];
  workspaceState = new Map(); // Survives reloads within one test
});

afterEach(() => {
  running.forEach((w) => w.close());
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const wait = () => new Promise((r) => setTimeout(r, 100));

function fakeWebview() {
  const webview = { html: '', posted: [], onDidReceiveMessage: (f) => { webview.receive = f; }, postMessage: async (m) => { webview.posted.push(structuredClone(m)); } };
  return webview;
}

function fakePanel(title) {
  const panel = { title, revealed: 0, disposed: false, visible: true, onDidChangeViewState: (f) => { panel.setVisible = (v) => { panel.visible = v; f(); }; }, webview: fakeWebview(), reveal(...args) { this.revealed++; this.revealArgs = args; }, onDidDispose: (f) => { panel.close = f; }, dispose() { this.disposed = true; this.close?.(); } }; // Like VS Code, dispose() tells the listener
  return panel;
}

/**
 * Opens one window. Calling it again after close() acts as a reload.
 * The whole pane (w.view) is opened right away; pass { pane: false } to start without it.
 */
async function openWindow({ pane = true } = {}) {
  const w = { panels: [], commands: {}, executed: [], serializers: {}, items: {}, infos: [], external: [], warnings: [], errors: [], opened: [], picks: [], settings: {}, answer: undefined };
  const disposable = { dispose() {} };
  vscode = {
    env: { language: 'ja', openExternal: async (u) => { w.external.push(u.fsPath); return true; } }, ThemeColor: class {}, Range: class { constructor(...a) { this.at = a; } },
    ConfigurationTarget: { Global: 1, Workspace: 2 }, StatusBarAlignment: { Left: 1 }, ViewColumn: { Active: -1, Beside: -2 }, ExtensionMode: { Test: 3 },
    Uri: { file: (fsPath) => ({ fsPath }), parse: (value) => ({ fsPath: value, toString: () => value }), from: (parts) => parts, joinPath: (u, ...p) => ({ fsPath: path.join(u.fsPath, ...p) }) },
    TabInputWebview: class { constructor(viewType) { this.viewType = viewType; } },
    window: {
      tabGroups: { all: [], activeTabGroup: undefined, onDidChangeTabs: (f) => { w.tabsChanged = f; return disposable; }, onDidChangeTabGroups: () => disposable },
      state: { focused: true },
      createStatusBarItem: (id) => (w.items[id] = { show() { this.shown = true; }, hide() { this.shown = false; }, dispose() {} }),
      registerWebviewPanelSerializer: (type, s) => { w.serializers[type] = s; return disposable; },
      onDidChangeWindowState: (f) => { w.focusChanged = f; return disposable; },
      createWebviewPanel: (type, title, column, options) => { const p = fakePanel(title); p.column = column; p.webview.options = options; if (type === 'claudeSidePanel.full') w.view = p; else if (type === 'claudeSidePanel.chat') (w.chatPanels ??= []).push(p); else w.panels.push(p); return p; },
      showTextDocument: async (u) => { w.opened.push(u); }, showErrorMessage: async (m) => { w.errors.push(m); },
      showSaveDialog: async (o) => { w.suggested = o.defaultUri.fsPath; return o.defaultUri; },
      showQuickPick: async (items) => { w.picks = items; return items.find((i) => i.label.endsWith(w.answer)); },
      showInformationMessage: async (m) => { w.infos.push(m); },
      showWarningMessage: async (m) => { w.warnings.push(m); return w.answer; },
    },
    RelativePattern: class {},
    workspace: { createFileSystemWatcher: () => ({ ...disposable, onDidChange: (f) => { w.promptChanged = f; return disposable; }, onDidCreate: () => disposable, onDidDelete: () => disposable }), workspaceFolders: [{ uri: { fsPath: home } }], onDidChangeWorkspaceFolders: () => disposable, onDidChangeConfiguration: (f) => { w.configChanged = f; return disposable; },
      fs: { writeFile: async (u, data) => fs.writeFileSync(u.fsPath, data) },
      registerTextDocumentContentProvider: (_s, p) => { w.text = p; return disposable; }, openTextDocument: async (u) => u, getConfiguration: () => ({
        get: (k, d) => w.settings[k] ?? d,
        // As VS Code answers it: the value set in the workspace, if any
        inspect: (k) => ({ workspaceValue: w.workspaceSettings?.[k] }),
        update: async (k, v, target) => {
          if (w.updateFails) throw new Error('could not write the settings');
          (w.updates ??= []).push({ key: k, value: v, target });
          w.settings[k] = v;
        },
      }) },
    commands: { registerCommand: (id, f) => { w.commands[id] = f; return disposable; }, executeCommand: async (id, ...args) => { if (id === 'vscode.open') w.opened.push(args); else w.executed.push(id); } },
  };
  const context = { environmentVariableCollection: { replace: (k, v) => { w.terminalEnv = { ...w.terminalEnv, [k]: v }; } }, subscriptions: [], extensionMode: 3, asAbsolutePath: (p) => path.join(root, p), extensionUri: { fsPath: root }, storageUri: { fsPath: path.join(home, 'storage') }, globalState: { get() {} }, workspaceState: { get: (k) => workspaceState.get(k), update: async (k, v) => { workspaceState.set(k, structuredClone(v)); } } };
  delete require.cache[require.resolve('../dist/extension.js')]; // Load it fresh every time, as a real reload does
  await require('../dist/extension.js').activate(context);
  w.close = () => { context.subscriptions.splice(0).forEach((s) => s.dispose()); };
  running.push(w);

  w.setVisible = (v) => w.view.setVisible(v);
  w.sessions = () => w.view.webview.posted.filter((m) => m.sessions).at(-1).sessions;
  if (pane) {
    w.commands['claudeSidePanel.show']();
    w.view.webview.receive({ type: 'ready' });
  }
  return w;
}

/** Connects in place of server.js */
async function connect(sessionId, cwd, hello = {}) {
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  const { port, token } = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  let received = '';
  socket.on('data', (d) => { received += d; });
  const send = async (message) => { socket.write(`${JSON.stringify(message)}\n`); await wait(); };
  await send({ type: 'hello', token, sessionId, cwd, ...hello });
  return {
    state: (panes, task = null) => send({ type: 'state', state: { task, panes } }),
    tasks: (tasks) => send({ type: 'state', state: { tasks, panes: [], questions: [], notes: [] } }),
    ask: (questions, panes = []) => send({ type: 'state', state: { tasks: [], panes, questions, notes: [] } }),
    send,
    received: () => received,
    end: async () => { socket.destroy(); await wait(); },
  };
}

const page = (id, title, html) => ({ id, title, html });
const task = { title: 't', total: 4, done: 2, steps: [], note: '', state: 'running', startedAt: 1, updatedAt: 1 };

test('opens in an editor, shows updates, and can be reopened after closing', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  await claude.state([page('p', 'A', '<p>1</p>')]);

  const open = () => w.view.webview.receive({ type: 'openInEditor', sessionId: 's', paneId: 'p' });
  open();
  assert.equal(w.panels.length, 1);
  assert.equal(w.panels[0].title, 'A');
  w.panels[0].webview.receive({ type: 'ready' });
  const last = () => w.panels[0].webview.posted.at(-1);
  assert.equal(last().editorKey, 's/p');
  assert.equal(last().sessions[0].panes[0].html, '<p>1</p>');

  open(); // The second time brings the existing one to the front
  assert.equal(w.panels.length, 1);
  assert.equal(w.panels[0].revealed, 1);

  await claude.state([page('p', 'B', '<p>2</p>')]);
  assert.equal(w.panels[0].title, 'B');
  assert.equal(last().sessions[0].panes[0].html, '<p>2</p>');

  w.panels[0].close();
  open();
  assert.equal(w.panels.length, 2);
});

test('the pane and editor views come back even after restarting along with Claude', async () => {
  const first = await openWindow();
  const claude = await connect('s');
  await claude.state([page('p', 'A', '<p>日本語</p>')], task);
  await claude.end();
  first.close();

  const second = await openWindow({ pane: false });
  assert.equal(second.view, undefined); // Restoring alone does not open the pane on its own
  second.commands['claudeSidePanel.show']();
  second.view.webview.receive({ type: 'ready' });
  const [session] = second.sessions();
  assert.deepEqual(session.panes, [page('p', 'A', '<p>日本語</p>')]);
  assert.equal(session.tasks[0].done, 2);
  assert.equal(session.connected, false);
  assert.deepEqual(second.executed, []);

  const panel = fakePanel('');
  await second.serializers['claudeSidePanel.html'].deserializeWebviewPanel(panel, { editorKey: 's/p' });
  panel.webview.receive({ type: 'ready' });
  assert.equal(panel.webview.posted.at(-1).sessions[0].panes[0].html, '<p>日本語</p>');

  const missing = fakePanel('');
  await second.serializers['claudeSidePanel.html'].deserializeWebviewPanel(missing, { editorKey: 'no/such' });
  assert.ok(missing.disposed);
});

test('a page with the same id arriving after a reload replaces the tab instead of adding one', async () => {
  const first = await openWindow();
  const before = await connect('old');
  await before.state([page('p', 'A', '1'), page('q', 'Q', 'q')]);
  await before.end();
  first.close();

  const second = await openWindow();
  const after = await connect('new');
  await after.state([page('p', 'A', '2')]);
  const shown = second.sessions().flatMap((s) => s.panes.map((p) => `${s.id}:${p.id}:${p.html}`));
  assert.deepEqual(shown, ['new:p:2', 'old:q:q']);
});

test('a standalone editor follows updates from the new session after a reload and gets marked', async () => {
  const first = await openWindow();
  const before = await connect('old');
  await before.state([page('p', 'A', '1'), page('q', 'Q', '1')]);
  await before.end();
  first.close();

  const second = await openWindow();
  const restore = async (editorKey) => {
    const panel = fakePanel('');
    await second.serializers['claudeSidePanel.html'].deserializeWebviewPanel(panel, { editorKey });
    panel.webview.receive({ type: 'ready' });
    return panel;
  };
  const panel = await restore('old/p');
  panel.setVisible(false);
  const after = await connect('new');
  await after.state([page('p', 'A', '2'), page('q', 'Q', '2')]);
  assert.equal(panel.webview.posted.at(-1).sessions[0].panes[0].html, '2');
  assert.equal(panel.webview.posted.at(-1).editorKey, 'new/p');
  assert.equal(panel.title, '● A');
  assert.ok(second.view.webview.posted.at(-1).unseen.includes('new/p'));
  panel.setVisible(true);
  assert.equal(panel.title, 'A');
  assert.ok(!second.view.webview.posted.at(-1).unseen.includes('new/p')); // Viewing it in the editor also clears the dot in the pane

  await after.state([page('p', 'A', '3'), page('q', 'Q', '2')]);
  assert.equal(panel.title, 'A'); // Not marked while visible
  assert.ok(!second.view.webview.posted.at(-1).unseen.includes('new/p'));

  // An editor that first becomes visible after the replacement also shows the new one
  const late = await restore('old/q');
  assert.equal(late.webview.posted.at(-1).sessions[0].panes[0].html, '2');
});

test('closed pages do not come back on reload but can be opened from history, and history can be cleared', async () => {
  const first = await openWindow();
  const claude = await connect('s');
  await claude.state([page('p', '閉じる', '1'), page('q', '残す', '2')]);
  first.view.webview.receive({ type: 'dismiss', sessionId: 's', paneId: 'p' });
  await claude.end();
  first.close();

  const second = await openWindow();
  assert.deepEqual(second.sessions()[0].panes.map((p) => p.id), ['q']);
  second.answer = '閉じる';
  await second.commands['claudeSidePanel.history']();
  assert.equal(second.panels[0].title, '閉じる');

  second.answer = '消す';
  await second.commands['claudeSidePanel.clearHistory']();
  await second.commands['claudeSidePanel.history']();
  assert.deepEqual(second.picks.map((i) => i.label), ['残す']);
  assert.equal(fs.readdirSync(path.join(home, 'storage', 'pages')).length, 1);
});

test('page input state comes back after a reload and in a standalone editor, is not sent to Claude, and invalid state is dropped', async () => {
  const first = await openWindow();
  const claude = await connect('s');
  await claude.state([page('p', 'A', '<input type=checkbox>'), page('q', 'B', 'b')]);
  const state = { hash: '22:abc', fields: '{"0":["checkbox",true]}', data: '{"k":1}', answer: { question: 'x', json: '{"row":2}' }, at: 1 };
  first.view.webview.receive({ type: 'pageState', key: 's/p', state });
  first.view.webview.receive({ type: 'pageState', key: 's/big', state: { ...state, fields: 'x'.repeat(300_000) } }); // Too large
  first.view.webview.receive({ type: 'pageState', key: 's/bad', state: { ...state, hash: 1 } }); // Wrong shape
  first.view.webview.receive({ type: 'pageState', key: 's/q', state: { hash: 'h', at: 2, evil: 'x' } }); // Extra fields are not kept
  await wait(); // What would be sent to Claude would be on its socket by now
  assert.ok(!claude.received().includes('row'));
  await claude.end();
  first.close(); // Written out on shutdown

  const second = await openWindow();
  const { states } = second.view.webview.posted.at(-1);
  assert.deepEqual(states['s/p'], state);
  assert.deepEqual(states['s/q'], { hash: 'h', at: 2 });
  assert.ok(!('s/big' in states) && !('s/bad' in states)); // Each invalid state has a key of its own, so it cannot hide behind a valid one

  const panel = fakePanel('');
  await second.serializers['claudeSidePanel.html'].deserializeWebviewPanel(panel, { editorKey: 's/p' });
  panel.webview.receive({ type: 'ready' });
  assert.deepEqual(panel.webview.posted.at(-1).states, { 's/p': state });

  second.view.webview.receive({ type: 'dismiss', sessionId: 's', paneId: 'p' });
  second.answer = '消す';
  await second.commands['claudeSidePanel.clearHistory']();
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'storage', 'states.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved), ['s/q']); // Cleared together with history
});

test('opens the pane in one editor tab, brings it to the front when shown again, and restores it on reload', async () => {
  const w = await openWindow({ pane: false });
  w.commands['claudeSidePanel.show']('progress');
  const pane = w.view;
  const claude = await connect('s');
  await claude.state([page('p', 'P', '1')], task);
  assert.deepEqual(pane.column, { viewColumn: -1, preserveFocus: false });
  assert.equal(w.panels.length, 0); // Only the pane exists; page editors are counted separately
  pane.webview.receive({ type: 'ready' });
  assert.equal(pane.webview.posted.at(-1).startTab, 'progress');
  assert.equal(pane.webview.posted.at(-1).sessions[0].panes[0].id, 'p');
  assert.equal('full' in pane.webview.posted.at(-1), false);
  pane.webview.receive({ type: 'active', tab: 'progress' });

  w.commands['claudeSidePanel.show']('s/p'); // The second time only brings it to the front and switches the tab
  assert.equal(w.view, pane);
  assert.equal(pane.revealed, 1);
  assert.equal(pane.webview.posted.at(-1).startTab, 's/p');
  pane.webview.receive({ type: 'ready' }); // Moving it to another window recreates it
  assert.equal(pane.webview.posted.at(-1).startTab, undefined);

  // While it is open, a new page does not open another one
  pane.webview.receive({ type: 'active', tab: 's/p' });
  pane.setVisible(false);
  await claude.state([page('p', 'P', '1'), page('q', 'Q', '1')], task);
  assert.equal(w.view, pane);
  assert.equal(pane.title, '● Side Panel');
  pane.setVisible(true);
  assert.equal(pane.title, 'Side Panel');

  // It can be closed from the pane
  pane.webview.receive({ type: 'dismiss', sessionId: 's', paneId: 'q' });
  assert.deepEqual(w.sessions()[0].panes.map((p) => p.id), ['p']);

  pane.close();
  await claude.state([page('p', 'P', '1'), page('r', 'R', '1')], task);
  assert.notEqual(w.view, pane); // After closing, the pane opens automatically again
  await claude.end();
  w.close();

  const reloaded = await openWindow({ pane: false });
  const restored = fakePanel('Side Panel');
  await reloaded.serializers['claudeSidePanel.full'].deserializeWebviewPanel(restored, { active: 's/p' });
  restored.webview.receive({ type: 'ready' });
  assert.deepEqual(restored.webview.posted.at(-1).sessions[0].panes.map((p) => p.id), ['p', 'r']);
});

test('there is no panel-area view, no revealIn setting and no openInEditor command', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.contributes.views, undefined);
  assert.equal(pkg.contributes.viewsContainers, undefined);
  assert.equal(pkg.contributes.menus['view/title'], undefined);
  const historyButton = pkg.contributes.menus['editor/title'].find((m) => m.command === 'claudeSidePanel.history');
  assert.match(historyButton.when, /claudeSidePanel.full.*claudeSidePanel.html/);
  assert.equal(pkg.contributes.configuration.properties['claudeSidePanel.revealIn'], undefined);
  assert.ok(!pkg.contributes.commands.some((c) => c.command === 'claudeSidePanel.openInEditor'));
  for (const file of ['package.nls.json', 'package.nls.ja.json']) {
    const nls = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    assert.ok(!Object.keys(nls).some((k) => /revealIn|openInEditor/.test(k)), file);
  }
  const w = await openWindow({ pane: false });
  assert.equal(w.commands['claudeSidePanel.openInEditor'], undefined);
  w.settings.revealIn = 'panel'; // An old value is simply ignored
  const claude = await connect('s');
  await claude.state([page('p', 'P', '1')]);
  assert.deepEqual(w.executed, []);
  assert.deepEqual(w.view.column, { viewColumn: -2, preserveFocus: true });
});

test('unseen updates mark the tab and the editor title, and the marks clear when opened', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  const unseen = () => w.view.webview.posted.at(-1).unseen;
  const look = (tab) => w.view.webview.receive({ type: 'active', tab });
  await claude.state([page('p', 'P', '1'), page('q', 'Q', '1')], task);
  ['progress', 's/p', 's/q'].forEach(look);

  await claude.state([page('p', 'P', '2'), page('q', 'Q', '1')], task);
  assert.deepEqual(unseen(), ['s/p']); // Only the page that changed
  assert.equal(w.view.title, 'Side Panel'); // No mark while visible
  look('s/p');

  w.setVisible(false);
  await claude.state([page('p', 'P', '3'), page('q', 'Q', '1')], { ...task, done: 3 });
  look('s/p'); // A report sent while hidden does not count as seen
  assert.equal(w.view.title, '● Side Panel');

  w.setVisible(true);
  assert.deepEqual(unseen().sort(), ['progress', 's/p']);
  assert.equal(w.view.title, 'Side Panel');
  look('s/p');
  w.setVisible(false);
  assert.equal(w.view.title, '● Side Panel'); // For the progress not yet opened

  await claude.state([page('q', 'Q', '1')], { ...task, done: 3 });
  await claude.end(); // A disconnect does not count as an update
  assert.equal(w.view.title, '● Side Panel');
  w.close();

  const reloaded = await openWindow();
  assert.deepEqual(reloaded.view.webview.posted.at(-1).unseen, []); // Restoring alone does not mark anything
});

test('a tab docked beside the one in front counts as in view, and stops counting once put back', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  await claude.state([page('p', 'P', '1'), page('q', 'Q', '1')], task);
  ['progress', 's/p', 's/q'].forEach((tab) => w.view.webview.receive({ type: 'active', tab }));
  // The view answers each update with what it shows, as pane.html does
  const shows = (message) => w.view.webview.receive({ type: 'active', ...message });

  await claude.state([page('p', 'P', '2'), page('q', 'Q', '2')], task);
  shows({ tab: 's/q', also: 's/p' });
  w.setVisible(false);
  assert.equal(w.view.title, 'Side Panel'); // Both pages were in view

  w.setVisible(true);
  shows({ tab: 's/q' }); // Put back
  await claude.state([page('p', 'P', '3'), page('q', 'Q', '2')], task);
  shows({ tab: 's/q' });
  w.setVisible(false);
  assert.equal(w.view.title, '● Side Panel'); // The page put back was updated out of view
  w.close();
});

test('the saved pages stay within 50 closed ones; "Open Past Page" lists all the history has', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  const keep = page('keep', '表示中', 'x');
  for (let i = 0; i < 6; i++) {
    await claude.state([keep, ...Array.from({ length: 10 }, (_, n) => page(`${i}-${n}`, `${i}-${n}`, 'x'))]);
  }
  await claude.state([keep]);
  await w.commands['claudeSidePanel.history']();
  assert.equal(fs.readdirSync(path.join(home, 'storage', 'pages')).length, 51); // 50 closed and the one on screen
  assert.equal(w.picks.length, 61);
  assert.ok(w.picks.some((i) => i.label === '表示中'));
});

test('questions notify the user when not in view and can be answered from either the pane or a standalone editor', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  const status = w.items['claudeSidePanel.status'];
  const question = (id, paneId) => ({ id, text: `${id}?`, options: [], multiple: false, paneId });
  w.view.webview.receive({ type: 'active', tab: 'progress' });

  await claude.ask([question('q0')]);
  assert.deepEqual(w.infos, []); // A question without a page is drawn at the bottom of the pane whatever is in front, so it is in view
  w.view.webview.receive({ type: 'active', tab: 'settings' }); // ... except the settings, which hide it

  await claude.ask([question('q1')]);
  assert.deepEqual(w.infos, ['Claude からの質問: q1?']);
  assert.deepEqual(w.view.webview.posted.at(-1).unseen, ['questions']);
  assert.match(status.text, /質問/);
  assert.deepEqual(status.command.arguments, ['questions', 's']); // The session too, so the pane can show it from another chat
  w.view.webview.receive({ type: 'answer', sessionId: 's', questionId: 'q1', answer: { text: 'はい' } });
  await wait();
  assert.match(claude.received(), /"type":"answer","questionId":"q1","answer":\{"text":"はい"\}/);
  assert.equal(status.text, '$(window)'); // With nothing going on, only the entry point to open it

  await claude.ask([], [page('p', 'P', '1')]);
  w.view.webview.receive({ type: 'openInEditor', sessionId: 's', paneId: 'p' });
  const [panel] = w.panels;
  panel.webview.receive({ type: 'ready' });
  panel.setVisible(false);
  await claude.ask([question('q2', 'p')], [page('p', 'P', '1')]);
  assert.equal(panel.title, '● P');
  const [session] = panel.webview.posted.at(-1).sessions;
  assert.equal(session.questions[0].id, 'q2');
  panel.webview.receive({ type: 'answer', sessionId: session.id, questionId: 'q2', answer: { page: [1] } });
  await wait();
  assert.match(claude.received(), /"questionId":"q2","answer":\{"page":\[1\]\}/);
  assert.deepEqual(panel.webview.posted.at(-1).sessions[0].questions, []);
});

test('notifies when work finishes while not in view, and clears once the progress is seen', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  const status = w.items['claudeSidePanel.status'];
  w.view.webview.receive({ type: 'active', tab: 'progress' });
  await claude.state([], task);
  assert.equal(status.text, '$(sync~spin) 50% 2/4件');
  await claude.state([], { ...task, state: 'done', done: 4 });
  assert.deepEqual(w.infos, []); // It was in view, so no notification
  assert.equal(status.text, '$(window)');

  await claude.state([], task);
  w.setVisible(false);
  await claude.state([], { ...task, state: 'failed', note: 'だめ' });
  assert.deepEqual(w.infos, ['失敗: t（だめ）']);
  assert.equal(status.text, '$(error) 失敗');
  w.setVisible(true);
  w.view.webview.receive({ type: 'active', tab: 'progress' });
  assert.equal(status.text, '$(window)');
  assert.ok(status.shown);
  assert.deepEqual(status.command, { command: 'claudeSidePanel.show', title: 'Side Panel', arguments: ['progress'] });
});

test('a main bar plus two subagent bars give one "done" notification, when the last bar ends', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  const status = w.items['claudeSidePanel.status'];
  w.view.webview.receive({ type: 'active', tab: 'progress' });
  w.setVisible(false);
  const bar = (id, state) => ({ ...task, id, title: id, state, updatedAt: Date.now() });
  await claude.tasks([bar('main', 'running'), bar('sub-a', 'running'), bar('sub-b', 'running')]);
  await claude.tasks([bar('main', 'running'), bar('sub-a', 'done'), bar('sub-b', 'running')]);
  await claude.tasks([bar('main', 'running'), bar('sub-a', 'done'), bar('sub-b', 'done')]);
  assert.deepEqual(w.infos, []); // The main bar still runs
  assert.match(status.text, /50%/);
  await claude.tasks([bar('main', 'done'), bar('sub-a', 'done'), bar('sub-b', 'done')]);
  assert.deepEqual(w.infos, ['完了: main']);
  assert.equal(status.text, '$(check) 完了'); // One result, not three

  // The main bar ends first and a subagent bar last: still one notification, naming the failed bar
  await claude.tasks([bar('main', 'running'), bar('sub-a', 'running')]);
  await claude.tasks([bar('main', 'done'), bar('sub-a', 'running')]);
  assert.equal(w.infos.length, 1);
  await claude.tasks([bar('main', 'done'), bar('sub-a', 'failed')]);
  assert.deepEqual(w.infos, ['完了: main', '失敗: sub-a']);
});

test('a subagent bar nobody has updated for five minutes does not hold back the done notification', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  w.setVisible(false);
  const bar = (id, state, updatedAt = Date.now()) => ({ ...task, id, title: id, state, updatedAt });
  const old = Date.now() - 6 * 60 * 1000;
  await claude.tasks([bar('main', 'running'), bar('sub-a', 'running', old)]);
  await claude.tasks([bar('main', 'done'), bar('sub-a', 'running', old)]);
  assert.deepEqual(w.infos, ['完了: main']);
  // A recent subagent bar still holds it back, and a stale main bar does not count as forgotten
  await claude.tasks([bar('main', 'running'), bar('sub-b', 'running')]);
  await claude.tasks([bar('main', 'done'), bar('sub-b', 'running')]);
  assert.equal(w.infos.length, 1);
  await claude.tasks([bar('main', 'done'), bar('sub-b', 'done')]);
  assert.equal(w.infos.length, 2);
});

test('new content opens the pane in the background in the editor beside, and later updates do not bring it to the front', async () => {
  const w = await openWindow({ pane: false });
  const claude = await connect('s');
  await claude.state([page('p', 'P', '1')]);
  assert.deepEqual(w.executed, []);
  const pane = w.view;
  assert.deepEqual(pane.column, { viewColumn: -2, preserveFocus: true });
  pane.setVisible(false);
  await claude.state([page('p', 'P', '1'), page('q', 'Q', '1')]);
  assert.equal(w.view, pane);
  assert.equal(pane.revealed, 0);
  w.commands['claudeSidePanel.show']('s/q'); // e.g. the "Answer" action in a notification
  assert.equal(pane.revealed, 1);
});

test('autoReveal off keeps the pane closed when new content arrives', async () => {
  const w = await openWindow({ pane: false });
  w.settings.autoReveal = false;
  const claude = await connect('s');
  await claude.state([page('p', 'P', '1')]);
  assert.equal(w.view, undefined);
});

test('the button on the Claude Code tab opens the pane beside it', async () => {
  const w = await openWindow({ pane: false });
  w.commands['claudeSidePanel.openBeside']();
  const pane = w.view;
  assert.deepEqual(pane.column, { viewColumn: -2, preserveFocus: false });
  w.commands['claudeSidePanel.openBeside']();
  assert.equal(w.view, pane);
  assert.equal(pane.revealed, 1);
});

test('the pane pairs each hook session with the MCP session of the same folder, and orders sessions by first sight', async () => {
  const w = await openWindow();
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  const { port, token } = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  const send = async (activity) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(`${JSON.stringify({ type: 'log', token, activity })}\n`);
    await wait();
  };
  const first = await connect('m1', path.join(home, 'one'));
  await first.state([], task);
  const second = await connect('m2', path.join(home, 'two'));
  await second.state([], task);
  const now = Date.now();
  // The second folder's hook session starts first, but each is paired by folder
  await send({ session: 'h2', cwd: path.join(home, 'two'), at: now, kind: 'prompt' });
  await send({ session: 'h1', cwd: path.join(home, 'one'), at: now + 1, kind: 'prompt' });
  const posted = () => w.view.webview.posted.filter((m) => m.type === 'activity').at(-1);
  assert.deepEqual(posted().links, { h1: 'm1', h2: 'm2' });
  await second.state([], { ...task, done: 3 }); // A later update of the sessions carries the links too
  assert.deepEqual(w.view.webview.posted.filter((m) => m.type === 'sessions').at(-1).links, { h1: 'm1', h2: 'm2' });
  // Newest first by first sight, and more events do not reorder
  assert.deepEqual(posted().activity.map((a) => a.session), ['h1', 'h2']);
  await send({ session: 'h2', cwd: path.join(home, 'two'), at: now + 500, kind: 'tool', id: 't', tool: 'Bash' });
  assert.deepEqual(posted().activity.map((a) => a.session), ['h1', 'h2']);
  assert.deepEqual(w.view.webview.posted.filter((m) => m.type === 'sessions').at(-1).sessions.map((s) => s.id), ['m2', 'm1']); // MCP sessions: newest first as well
  assert.equal(w.view.webview.posted.filter((m) => m.type === 'sessions').at(-1).hooks, false);
});

test('the Claude status shows in the status bar and the pane, and late events do not roll it back', async () => {
  const w = await openWindow();
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  const { port, token } = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  const send = async (activity, key = token) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(`${JSON.stringify({ type: 'log', token: key, activity })}\n`);
    await wait();
  };
  const now = Date.now();
  const item = w.items['claudeSidePanel.activity'];
  const latest = () => w.view.webview.posted.filter((m) => m.type === 'activity').at(-1).activity;
  const base = { session: 'c1', cwd: path.join(home, 'myproj') };
  await send({ ...base, at: now, kind: 'prompt' });
  assert.match(item.text, /考え中/);
  await send({ ...base, at: now + 1, kind: 'tool', id: 't1', tool: 'Bash', text: 'npm test' });
  await send({ ...base, at: now + 2, kind: 'agentStart', id: 'a1', text: 'Explore' });
  await send({ ...base, at: now + 3, kind: 'tool', id: 't9', tool: 'Read', inAgent: true }); // Inside a subagent
  assert.match(item.text, /Bash: npm test .*organization\) 1/);
  assert.deepEqual(latest()[0].tool.name, 'Bash');
  assert.match(item.tooltip, /\n {2}Explore(\n|$)/); // The running subagent is listed in the tooltip
  assert.equal(latest()[0].subagents[0].type, 'Explore');
  assert.equal(latest()[0].folder, 'myproj');
  await send({ ...base, at: now + 4, kind: 'permission', text: '許可が要ります' });
  assert.match(item.text, /許可待ち/);
  assert.ok(item.backgroundColor);
  await send({ ...base, at: now + 10, kind: 'stop', usage: { context: 68_000, input: 500_000, output: 3000 } });
  await send({ ...base, at: now + 5, kind: 'toolDone', id: 't1', usage: { context: 1 } }); // Arrived late
  assert.match(item.text, /入力待ち .*organization\) 1 · 68k トークン/);
  assert.match(item.tooltip, /myproj[\s\S]*500[,.\s\u202f]?000/);
  assert.equal(latest()[0].state, 'idle');
  await send({ ...base, at: now + 11, kind: 'agentStop', id: 'a1' });
  await send({ ...base, at: now + 12, kind: 'tool', id: 't2', tool: 'Edit', text: 'a.ts' }, 'wrong'); // Wrong token
  assert.equal(latest()[0].agents, 0);
  assert.equal(latest()[0].state, 'idle');
  await send({ ...base, at: now + 13, kind: 'end' });
  assert.deepEqual(latest(), []);
  assert.equal(item.shown, false);
  // A newly opened view also gets it along with the full state
  await send({ ...base, at: now + 14, kind: 'prompt' });
  w.view.webview.receive({ type: 'ready' });
  assert.equal(w.view.webview.posted.at(-1).activity[0].state, 'thinking');
});

test('showSubagents hides every subagent display live, and turning it on again shows the state that was recorded meanwhile', async () => {
  const w = await openWindow();
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  const { port, token } = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  const send = async (activity) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(`${JSON.stringify({ type: 'log', token, activity })}\n`);
    await wait();
  };
  const toggle = (on) => {
    w.settings.showSubagents = on;
    w.configChanged({ affectsConfiguration: (k) => 'claudeSidePanel.showSubagents'.startsWith(k) });
  };
  const now = Date.now();
  const item = w.items['claudeSidePanel.activity'];
  const latest = () => w.view.webview.posted.filter((m) => m.type === 'activity').at(-1).activity;
  const base = { session: 'c1', cwd: path.join(home, 'myproj') };
  await send({ ...base, at: now, kind: 'prompt' });
  await send({ ...base, at: now + 1, kind: 'agentStart', id: 'a1', text: 'Explore' });
  assert.match(item.text, /organization\) 1/);
  assert.match(item.tooltip, /1 subagent running|サブエージェント 1 個/);
  assert.match(item.tooltip, /\n {2}Explore(\n|$)/);
  assert.equal(latest()[0].subagents.length, 1);

  toggle(false); // Takes effect at once, without a reload
  assert.doesNotMatch(item.text, /organization/);
  assert.doesNotMatch(item.tooltip, /subagent|サブエージェント|Explore/);
  assert.equal(latest()[0].agents, 0);
  assert.deepEqual(latest()[0].subagents, []);

  // Events are still recorded while hidden, and stay hidden
  await send({ ...base, at: now + 2, kind: 'agentStart', id: 'a2', text: 'Plan' });
  assert.doesNotMatch(item.text, /organization/);
  assert.deepEqual(latest()[0].subagents, []);

  toggle(true);
  assert.match(item.text, /organization\) 2/);
  assert.deepEqual(latest()[0].subagents.map((r) => r.type).sort(), ['Explore', 'Plan']);
});

test('the work log is gone: its file is deleted, its commands do not exist, and events from old hooks are ignored', async () => {
  const storage = path.join(home, 'storage');
  fs.mkdirSync(storage, { recursive: true });
  fs.writeFileSync(path.join(storage, 'log.json'), '{"entries":[],"lists":[]}');
  fs.writeFileSync(path.join(storage, 'other.json'), '{}');
  const w = await openWindow();
  assert.ok(!fs.existsSync(path.join(storage, 'log.json')));
  assert.ok(fs.existsSync(path.join(storage, 'other.json'))); // Only our own log file
  for (const id of ['startLog', 'stopLog', 'clearLog']) assert.equal(w.commands[`claudeSidePanel.${id}`], undefined);
  assert.equal(typeof w.commands['claudeSidePanel.startActivity'], 'function');
  assert.equal(typeof w.commands['claudeSidePanel.stopActivity'], 'function');
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  const { port, token } = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  const event = { kind: 'edit', at: 1, failed: false, file: 'C:/a.ts', text: 'a.ts' };
  socket.write(`${JSON.stringify({ type: 'log', token, event })}\n`); // What a hook before this change sends
  await wait();
  assert.equal('log' in w.view.webview.posted.at(-1), false);
  assert.equal(w.view.webview.posted.at(-1).hooks, false);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(!pkg.contributes.commands.some((c) => /Log$/.test(c.command)));
});

test('a page can be exported to a browser, a file, or plain text', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  await claude.state([page('p', '比較: A/B', '<p>1</p>'), page('q', 'a"</title><script>x()</script>', '<p>2</p>')]);
  const menu = async (answer) => {
    w.answer = answer;
    w.view.webview.receive({ type: 'pageMenu', sessionId: 's', paneId: 'p', doc: '<p title="x">1</p>', background: 'red;}</style>' });
    await wait();
  };
  await menu('ブラウザーで開く');
  const html = fs.readFileSync(w.external[0], 'utf8');
  assert.ok(html.includes('srcdoc="&lt;p title=&quot;x&quot;>1&lt;/p>"'));
  assert.match(html, /<iframe sandbox="allow-scripts" /); // Scripts run, but the page cannot reach the document around it
  assert.ok(!html.includes('allow-same-origin'));
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
  assert.ok(html.includes('background:transparent'));
  // A title with markup does not become markup in the exported file
  w.answer = 'ブラウザーで開く';
  w.view.webview.receive({ type: 'pageMenu', sessionId: 's', paneId: 'q', doc: '<p>2</p>' });
  await wait();
  const exported = fs.readFileSync(w.external.at(-1), 'utf8');
  assert.ok(!exported.includes('<script>x()') && exported.includes('a&quot;&lt;/title>&lt;script>x()'), exported.slice(0, 600));
  await menu('HTML ファイルに書き出す');
  assert.equal(path.basename(w.suggested), '比較_ A_B.html');
  assert.ok(fs.existsSync(w.suggested));
  await menu('中身をテキストとして開く');
  assert.equal(w.text.provideTextDocumentContent(w.opened[0]), '<p>1</p>');
});

test('shows a chosen file in a standalone editor and restores it on reload', async () => {
  const w = await openWindow();
  const file = path.join(home, 'a.html');
  fs.writeFileSync(file, '1');
  await w.commands['claudeSidePanel.showFile']({ fsPath: file });
  const [panel] = w.panels;
  panel.webview.receive({ type: 'ready' });
  const { editorKey, sessions } = panel.webview.posted.at(-1);
  assert.equal(`${sessions[0].id}/${sessions[0].panes[0].id}`, editorKey);
  fs.writeFileSync(file, '2');
  await w.commands['claudeSidePanel.showFile']({ fsPath: file }); // Choosing it again reloads it
  assert.equal(panel.webview.posted.at(-1).sessions[0].panes[0].html, '2');
  await w.commands['claudeSidePanel.showFile']({ fsPath: path.join(home, 'a.txt') });
  assert.equal(w.errors.length, 1);

  const twin = fakePanel('');
  await w.serializers['claudeSidePanel.html'].deserializeWebviewPanel(twin, { editorKey });
  assert.ok(twin.disposed); // Already open, so no second copy
  panel.close();
  const restored = fakePanel('');
  await w.serializers['claudeSidePanel.html'].deserializeWebviewPanel(restored, { editorKey });
  restored.webview.receive({ type: 'ready' });
  assert.equal(restored.webview.posted.at(-1).sessions[0].panes[0].html, '2');
});

test('links can open only files inside the workspace', async () => {
  const w = await openWindow();
  fs.mkdirSync(path.join(home, 'src'));
  const file = path.join(home, 'src', '日本 語.ts');
  fs.writeFileSync(file, 'x');
  const click = async (href, beside = false) => { w.opened.length = 0; w.view.webview.receive({ type: 'openLink', href, beside }); await wait(); return w.opened[0]; };

  const [uri, options] = await click('src/日本 語.ts#L10-L12');
  assert.equal(uri.fsPath, file);
  assert.deepEqual(options.selection.at, [9, 0, 11, 0]);
  assert.equal((await click(`${file}:3`, true))[1].viewColumn, -2);
  assert.equal((await click('src/%E6%97%A5%E6%9C%AC%20%E8%AA%9E.ts'))[0].fsPath, file);
  assert.equal((await click(new URL(`file:///${file.replaceAll('\\', '/')}`).href))[0].fsPath, file);

  const link = path.join(os.tmpdir(), `claude-side-panel-link-${process.pid}`); // A folder opened through a link, and the path of its real location
  fs.symlinkSync(home, link, 'junction');
  vscode.workspace.workspaceFolders = [{ uri: { fsPath: link } }];
  try {
    assert.equal((await click(`${fs.realpathSync.native(file)}:3`))[0].fsPath, path.join(link, 'src', '日本 語.ts'));
  } finally {
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: home } }];
    fs.unlinkSync(link);
  }

  for (const bad of ['../x', path.join(root, 'package.json'), '\\\\server\\share\\a', 'src', 'command:foo', 'none.ts', '%E0%A4%A']) {
    assert.equal(await click(bad), undefined, bad);
  }
  assert.equal(w.warnings.length, 7);
});

test('choosing to edit instructions creates and opens a template file, and does not recreate it the second time', async () => {
  const w = await openWindow();
  const file = path.join(home, 'side-panel-instructions.md');
  await w.commands['claudeSidePanel.editInstructions']();
  assert.equal(w.opened[0].fsPath, file);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /progress_start/);
  const { loadInstructions } = require('../dist/instructions.js');
  assert.equal(loadInstructions('組み込み'), '組み込み'); // If the template is unchanged, neither its explanation nor its examples are passed on
  fs.writeFileSync(file, '自分の指示');
  await w.commands['claudeSidePanel.editInstructions']();
  assert.equal(fs.readFileSync(file, 'utf8'), '自分の指示');
});

test('text inside a notification does not become a link that runs a command', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  const bad = '[押して](command:workbench.action.terminal.new)';
  w.view.webview.receive({ type: 'openLink', href: bad, beside: false });
  w.setVisible(false);
  await claude.ask([{ id: 'q', text: bad, options: [], multiple: false }]);
  await claude.state([], task);
  await claude.state([], { ...task, title: bad, note: bad, state: 'done' });
  const shown = [...w.warnings, ...w.infos];
  assert.equal(shown.length, 3);
  for (const message of shown) {
    assert.ok(message.includes('command:'), message);
    assert.ok(!message.includes(']('), message);
  }
});

test('finished progress is not replaced by other progress until seen, and goes away when closed', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  const status = w.items['claudeSidePanel.status'];
  w.setVisible(false);
  const tasks = (a, b) => claude.tasks([{ ...task, id: 'a', title: 'A', state: a }, { ...task, id: 'b', title: 'B', state: b }]);
  await tasks('running', 'running');
  await tasks('failed', 'running');
  assert.match(status.text, /50%/); // Running progress takes priority
  await tasks('failed', 'done');
  assert.equal(status.text, '$(error) 失敗');
  assert.equal(status.tooltip, '失敗: A'); // Reported once for the session, naming the failed bar
  await claude.tasks([{ ...task, id: 'b', title: 'B', state: 'done' }]);
  assert.equal(status.text, '$(window)'); // A was closed, and its result went with it
});

test('a question on a page being viewed in a standalone editor neither notifies nor interrupts the pane', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  const question = (id, paneId) => ({ id, text: `${id}?`, options: [], multiple: false, paneId });
  const pages = [page('p', 'P', '1')];
  await claude.ask([], pages);
  w.view.webview.receive({ type: 'openInEditor', sessionId: 's', paneId: 'p' });
  const full = w.view;
  full.setVisible(false);
  await claude.ask([question('q1', 'p')], pages);
  assert.deepEqual(w.infos, []);
  assert.equal(full.revealed, 0);
  await claude.ask([question('q1', 'p'), question('q2')], pages);
  assert.equal(full.revealed, 1);
  await claude.ask([question('q1', 'p'), question('q2')], [...pages, page('r', 'R', '1')]); // An update unrelated to the question
  assert.equal(full.revealed, 1);
  w.settings.autoReveal = false;
  await claude.ask([question('q3')], pages);
  assert.equal(full.revealed, 1);
});

test('tabs closed while disconnected do not come back on reconnect', async () => {
  const w = await openWindow();
  const pages = [page('p', 'P', '1'), page('q', 'Q', '1')];
  const before = await connect('s');
  await before.state(pages);
  await before.end();
  w.view.webview.receive({ type: 'dismiss', sessionId: 's', paneId: 'p' });
  const after = await connect('s');
  await after.state(pages);
  assert.deepEqual(w.sessions()[0].panes.map((p) => p.id), ['q']);
  assert.match(after.received(), /"type":"dismiss","paneId":"p"/);
  await after.state(pages); // Pages sent again after that are shown
  assert.equal(w.sessions()[0].panes.length, 2);

  // A new page sent with the same id after closing is not closed
  await after.state(pages, { ...task, state: 'done' });
  await after.end();
  w.view.webview.receive({ type: 'dismiss', sessionId: 's', taskId: 'main' });
  w.view.webview.receive({ type: 'dismiss', sessionId: 's', paneId: 'q' });
  const again = await connect('s');
  await again.state([page('q', 'Q', '2')], { ...task, startedAt: 2 });
  assert.equal(w.sessions()[0].tasks.length, 1);
  assert.equal(w.sessions()[0].panes[0].html, '2');
  assert.ok(!again.received().includes('dismiss'));
});

test('a page that failed to save is saved again on the next update', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  const pages = path.join(home, 'storage', 'pages');
  fs.rmSync(pages, { recursive: true, force: true });
  fs.writeFileSync(pages, ''); // Make the folder impossible to create
  const error = console.error;
  console.error = () => {};
  await claude.state([page('p', 'P', '1')]);
  console.error = error;
  fs.rmSync(pages);
  await claude.state([page('p', 'P', '1')]);
  await claude.end();
  w.close();
  const second = await openWindow();
  assert.equal(second.sessions()[0].panes[0].html, '1');
});

test('connecting and disconnecting leave no half-done state even if they fail partway', async () => {
  const w = await openWindow();
  const file = path.join(home, 'settings.json');
  vscode.extensions = { getExtension: () => ({ extensionPath: path.join(home, 'claude') }) };
  const [PATH, HOME, USERPROFILE] = [process.env.PATH, process.env.HOME, process.env.USERPROFILE];
  Object.assign(process.env, { PATH: '', HOME: home, USERPROFILE: home });
  try {
    await w.commands['claudeSidePanel.connect'](); // Claude Code is not installed
    assert.equal(w.errors.length, 1);
    assert.ok(!fs.existsSync(file));

    fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ['mcp__side-panel', 'x'] } }));
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'side-panel': { command: 'x' } } }));
    await w.commands['claudeSidePanel.disconnect']();
    assert.match(w.errors[1], /解除しきれませんでした/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).permissions.allow, ['x']); // Whatever can be restored is restored
  } finally {
    Object.assign(process.env, { PATH, USERPROFILE });
    if (HOME === undefined) delete process.env.HOME;
    else process.env.HOME = HOME;
    if (USERPROFILE === undefined) delete process.env.USERPROFILE;
  }
});

/** Editor tabs: Claude chats by label, and the one in front (a file when front is undefined) */
function showTabs(w, labels, front) {
  w.chatTabs ??= new Map();
  const tabs = labels.map((label) => {
    if (!w.chatTabs.has(label)) w.chatTabs.set(label, { label, input: new vscode.TabInputWebview('mainThreadWebview-claudeVSCodePanel') });
    return w.chatTabs.get(label);
  });
  const file = { label: 'a.ts', input: {} };
  const group = { tabs: [...tabs, file], activeTab: tabs[labels.indexOf(front)] ?? file };
  vscode.window.tabGroups.all = [group];
  vscode.window.tabGroups.activeTabGroup = group;
  w.tabsChanged();
}

function transcript(id, title) {
  const dir = path.join(home, 'projects', 'p');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${JSON.stringify({ type: 'ai-title', aiTitle: title, sessionId: id })}\n`);
}

const lastPosted = (w) => w.view.webview.posted.filter((m) => 'chat' in m).at(-1).chat;
/** The chat in front, without the list of every open chat (checked in its own test) */
const lastChat = (w) => {
  const chat = lastPosted(w);
  if (!chat) return chat;
  const { chats, ...front } = chat;
  return front;
};

test('follows the Claude chat tab in front, keeps it while another tab is in front, and shows all when unsure', async () => {
  const w = await openWindow();
  transcript('claude-a', 'Alpha');
  transcript('claude-b', 'Beta');
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  const b = await connect('b', home, { claudeSessionId: 'claude-b' });
  await a.tasks([{ ...task, id: 'main' }]);
  await b.tasks([{ ...task, id: 'main' }]);
  assert.deepEqual(w.sessions().map((s) => s.claudeSessionId).sort(), ['claude-a', 'claude-b']);

  showTabs(w, ['Alpha', 'Beta'], 'Alpha');
  assert.deepEqual(lastChat(w), { id: 'claude-a', title: 'Alpha' });
  showTabs(w, ['Alpha', 'Beta']); // A file in front
  assert.equal(lastChat(w).id, 'claude-a');
  showTabs(w, ['Alpha', 'Beta'], 'Beta');
  assert.equal(lastChat(w).id, 'claude-b');
  showTabs(w, ['Alpha', 'Beta', 'Gamma'], 'Gamma');
  assert.deepEqual([lastChat(w).id, lastChat(w).title], [undefined, 'Gamma']);
  showTabs(w, [], undefined); // No chat in an editor tab: as before
  assert.equal(lastChat(w), null);
});

test('the pane title names the chat last in front, also when following is off', async () => {
  const w = await openWindow();
  assert.equal(w.view.title, 'Side Panel');
  showTabs(w, ['Alpha', 'Beta'], 'Alpha');
  assert.equal(w.view.title, 'Alpha');
  showTabs(w, ['Alpha', 'Beta']); // A file or the pane in front
  assert.equal(w.view.title, 'Alpha');
  w.settings.followActiveChat = false;
  showTabs(w, ['Alpha', 'Beta'], 'Beta');
  assert.equal(w.view.title, 'Beta');
  showTabs(w, ['Alpha', 'Beta']);
  showTabs(w, ['Alpha']); // The last one was closed: back to the one before
  assert.equal(w.view.title, 'Alpha');
  showTabs(w, ['Claude Code'], 'Claude Code'); // No title yet
  assert.equal(w.view.title, 'Side Panel');
});

test('a question in a chat that is not shown still notifies, and Answer leads to it', async () => {
  const w = await openWindow();
  transcript('claude-a', 'Alpha');
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  await a.tasks([]);
  const b = await connect('b', home, { claudeSessionId: 'claude-b' });
  await b.tasks([]);
  showTabs(w, ['Alpha'], 'Alpha');
  w.view.webview.receive({ type: 'scope', filter: 'claude-a' });
  w.view.webview.receive({ type: 'active', tab: 'questions' }); // Looking at the questions of the chat in front
  await b.ask([{ id: 'q', text: 'q?', options: [], multiple: false }]);
  assert.deepEqual(w.infos, ['Claude からの質問: q?']);
  assert.deepEqual(w.items['claudeSidePanel.status'].command.arguments, ['questions', 'b']);
  w.commands['claudeSidePanel.show']('questions', 'b');
  assert.equal(w.view.webview.posted.at(-1).reveal, 'b');
  w.view.webview.receive({ type: 'active', tab: 'questions' }); // The view got it
  w.setVisible(true);
  assert.equal(w.view.webview.posted.at(-1).reveal, undefined);
});

test('notifications follow what the view really filters on, not the chat tab in front', async () => {
  const w = await openWindow();
  transcript('claude-a', 'Alpha');
  transcript('claude-b', 'Beta');
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  await a.tasks([]);
  const b = await connect('b', home, { claudeSessionId: 'claude-b' });
  await b.tasks([]);
  showTabs(w, ['Alpha', 'Beta'], 'Alpha');
  w.view.webview.receive({ type: 'scope', filter: 'claude-a' });
  w.view.webview.receive({ type: 'active', tab: 'questions' });
  showTabs(w, ['Alpha', 'Beta'], 'Beta'); // The view holds this back while the user types
  await b.ask([{ id: 'q', text: 'q?', options: [], multiple: false }]);
  assert.deepEqual(w.infos, ['Claude からの質問: q?']);
});

test('a chat dragged out of the pane gets a Side Panel of its own, and closing it gives the chat back', async () => {
  const w = await openWindow();
  transcript('claude-a', 'Alpha');
  transcript('claude-b', 'Beta');
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  const b = await connect('b', home, { claudeSessionId: 'claude-b' });
  await a.tasks([{ ...task, id: 'main' }]);
  await b.tasks([{ ...task, id: 'main' }]);
  showTabs(w, ['Alpha', 'Beta'], 'Alpha');
  const mainPosted = () => w.view.webview.posted.filter((m) => m.sessions).at(-1);
  assert.deepEqual(mainPosted().detached, []);

  w.view.webview.receive({ type: 'detachChat', chatId: 'claude-b', title: 'Beta' });
  assert.equal(w.chatPanels.length, 1);
  const [own] = w.chatPanels;
  assert.equal(own.title, 'Beta');
  assert.equal(own.column, vscode.ViewColumn.Beside);
  own.webview.receive({ type: 'ready' });
  assert.equal(own.webview.posted.at(-1).lock, 'claude-b'); // Locked to its chat
  assert.deepEqual(mainPosted().detached, ['claude-b']); // The pane leaves it out
  assert.equal(mainPosted().lock, undefined);

  w.view.webview.receive({ type: 'detachChat', chatId: 'claude-b', title: 'Beta' }); // Again: the same one comes to the front
  assert.equal(w.chatPanels.length, 1);
  assert.equal(own.revealed, 1);
  w.view.webview.receive({ type: 'detachChat', chatId: '../x', title: 'X' }); // Not a session id
  own.webview.receive({ type: 'detachChat', chatId: 'claude-a', title: 'Alpha' }); // Only the pane can hand chats out
  assert.equal(w.chatPanels.length, 1);

  own.close(); // Closed: the chat is in the pane again
  assert.deepEqual(mainPosted().detached, []);
  w.view.webview.receive({ type: 'detachChat', chatId: 'claude-b', title: 'Beta' });
  assert.equal(w.chatPanels.length, 2);
});

test('the Side Panel of a chat takes its title from the chat, and a notification for the chat opens it', async () => {
  const w = await openWindow();
  transcript('claude-a', 'Alpha');
  transcript('claude-b', 'Beta');
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  const b = await connect('b', home, { claudeSessionId: 'claude-b' });
  await a.tasks([]);
  await b.tasks([]);
  showTabs(w, ['Alpha', 'Beta'], 'Alpha');
  w.view.webview.receive({ type: 'detachChat', chatId: 'claude-b', title: 'Beta' });
  const [own] = w.chatPanels;
  own.webview.receive({ type: 'ready' });
  showTabs(w, ['Alpha', 'Beta renamed'], 'Alpha'); // Not identified now: keeps the last title
  assert.equal(own.title, 'Beta');
  // A question in that chat is shown in its own view
  own.webview.receive({ type: 'active', tab: 'questions' });
  await b.ask([{ id: 'q', text: 'q?', options: [], multiple: false }]);
  assert.deepEqual(w.infos, []); // Watched there
  own.setVisible(false);
  await b.ask([{ id: 'q2', text: 'q2?', options: [], multiple: false }]);
  assert.equal(w.infos.length, 1);
  w.commands['claudeSidePanel.show']('questions', 'b');
  assert.equal(own.revealed > 0, true);
  assert.equal(own.webview.posted.at(-1).startTab, 'questions');
  assert.equal(w.view.webview.posted.at(-1).reveal, undefined); // Not in the pane, which leaves the chat out
});

test('what one view has seen stays unseen in another, and each view is marked for its own chats', async () => {
  const w = await openWindow();
  transcript('claude-a', 'Alpha');
  transcript('claude-b', 'Beta');
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  const b = await connect('b', home, { claudeSessionId: 'claude-b' });
  await a.tasks([{ ...task, id: 'main' }]);
  await b.tasks([{ ...task, id: 'main' }]);
  showTabs(w, ['Alpha', 'Beta'], 'Alpha');
  w.view.webview.receive({ type: 'detachChat', chatId: 'claude-b', title: 'Beta' });
  const [own] = w.chatPanels;
  own.webview.receive({ type: 'ready' });
  w.view.webview.receive({ type: 'active', tab: 'progress' });
  own.webview.receive({ type: 'active', tab: 'progress' });
  w.setVisible(false);
  own.setVisible(false);
  await a.tasks([{ ...task, id: 'main', done: 3 }]);
  assert.equal(w.view.title, '● Alpha');
  assert.equal(own.title, 'Beta'); // The update is not one of its chat
  await b.tasks([{ ...task, id: 'main', done: 3 }]);
  assert.equal(own.title, '● Beta');
  own.setVisible(true); // Looking at its Progress tab sees only what is of its chat
  own.webview.receive({ type: 'active', tab: 'progress' });
  assert.equal(own.title, 'Beta');
  assert.equal(w.view.title, '● Alpha');
  assert.deepEqual(w.view.webview.posted.filter((m) => m.sessions).at(-1).unseen.includes('progress'), true);
  showTabs(w, ['Alpha', 'Beta'], 'Beta'); // The chat in front has a tab of its own: the pane is not named after it
  w.setVisible(true);
  assert.equal(w.view.title, 'Alpha'); // but after the one chat left in it
  showTabs(w, ['Alpha', 'Beta', 'Gamma'], 'Beta');
  assert.equal(w.view.title, 'Side Panel'); // Two left: neither names it
});

test('the pane is not named after a picked chat once that chat has a tab of its own', async () => {
  const w = await openWindow();
  transcript('claude-a', 'Alpha');
  transcript('claude-b', 'Beta');
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  const b = await connect('b', home, { claudeSessionId: 'claude-b' });
  await a.tasks([{ ...task, id: 'main' }]);
  await b.tasks([{ ...task, id: 'main' }]);
  showTabs(w, ['Alpha', 'Beta'], 'Alpha');
  w.view.webview.receive({ type: 'scope', filter: 'claude-b' });
  assert.equal(w.view.title, 'Beta');
  w.view.webview.receive({ type: 'detachChat', chatId: 'claude-b', title: 'Beta' }); // Before the view says it filters on nothing
  assert.equal(w.view.title, 'Alpha');
});

test('a chat taken out of a pane that was filtering on it does not make the pane look hidden, and its questions open its own tab', async () => {
  const w = await openWindow();
  transcript('claude-a', 'Alpha');
  transcript('claude-b', 'Beta');
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  const b = await connect('b', home, { claudeSessionId: 'claude-b' });
  await a.tasks([]);
  await b.tasks([]);
  showTabs(w, ['Alpha', 'Beta'], 'Alpha');
  w.view.webview.receive({ type: 'scope', filter: 'claude-b' });
  w.view.webview.receive({ type: 'detachChat', chatId: 'claude-b', title: 'Beta' }); // The view has not yet said it filters on nothing
  const [own] = w.chatPanels;
  own.webview.receive({ type: 'ready' });
  w.view.webview.receive({ type: 'active', tab: 'questions' });
  await a.ask([{ id: 'qa', text: 'qa?', options: [], multiple: false }]);
  assert.deepEqual(w.infos, []); // Watched in the pane
  own.setVisible(false);
  await b.ask([{ id: 'qb', text: 'qb?', options: [], multiple: false }]);
  assert.equal(own.revealed > 0, true); // Brought forward, without opening anything else
  assert.equal(w.chatPanels.length, 1);
});

test('a Side Panel of a chat is restored after a reload and only for a valid chat', async () => {
  const w = await openWindow();
  const restore = async (state) => {
    const panel = fakePanel('Beta');
    await w.serializers['claudeSidePanel.chat'].deserializeWebviewPanel(panel, state);
    return panel;
  };
  const kept = await restore({ lock: 'claude-b' });
  assert.equal(kept.disposed, false);
  kept.webview.receive({ type: 'ready' });
  assert.equal(kept.webview.posted.at(-1).lock, 'claude-b');
  assert.deepEqual(w.view.webview.posted.at(-1).detached, ['claude-b']);
  assert.equal((await restore({ lock: 'claude-b' })).disposed, true); // One per chat
  assert.equal((await restore({})).disposed, true);
  assert.equal((await restore(undefined)).disposed, true);
});

test('a hook corrects the session id an MCP server kept from before /clear', async () => {
  const w = await openWindow();
  const a = await connect('a', home, { claudeSessionId: 'before-clear', claudePid: 111, since: Date.now() });
  await a.tasks([{ ...task, id: 'main' }]);
  assert.equal(w.sessions()[0].claudeSessionId, 'before-clear');
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  const { port, token } = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  const hook = async (activity) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(`${JSON.stringify({ type: 'log', token, activity })}\n`);
    await wait();
    socket.destroy();
  };
  const event = (session, kind, pid) => ({ session, kind, pid, at: Date.now(), cwd: home });
  await hook(event('another', 'prompt', 222)); // Another process
  assert.equal(w.sessions()[0].claudeSessionId, 'before-clear');
  await hook(event('after-clear', 'start', 111));
  await hook(event('before-clear', 'end', 111)); // Arrives late
  assert.equal(w.sessions()[0].claudeSessionId, 'after-clear');
  await a.tasks([{ ...task, id: 'main', done: 3 }]); // Later updates keep the corrected id
  assert.equal(w.sessions()[0].claudeSessionId, 'after-clear');
  await a.end();
  w.close();
  const again = await openWindow();
  assert.equal(again.sessions()[0].claudeSessionId, 'after-clear'); // Saved
  // The same server reconnects after the reload, still holding its old id: the saved process map corrects it
  const back = await connect('a', home, { claudeSessionId: 'before-clear', claudePid: 111, since: Date.now() - 60_000 });
  await back.tasks([{ ...task, id: 'main' }]);
  assert.equal(again.sessions().find((s) => s.connected).claudeSessionId, 'after-clear');
});

test('with followActiveChat off, no chat is followed', async () => {
  const w = await openWindow();
  transcript('claude-a', 'Alpha');
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  await a.tasks([{ ...task, id: 'main' }]);
  showTabs(w, ['Alpha'], 'Alpha');
  assert.equal(lastChat(w).id, 'claude-a');
  w.settings.followActiveChat = false;
  w.configChanged({ affectsConfiguration: (key) => 'claudeSidePanel.followActiveChat'.startsWith(key) });
  assert.equal(lastChat(w), null);
});

test('sends every open chat with the one in front, and the title names a chat picked in the pane', async () => {
  const w = await openWindow();
  transcript('claude-a', 'Alpha');
  transcript('claude-b', 'Beta');
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  const b = await connect('b', home, { claudeSessionId: 'claude-b' });
  await a.tasks([{ ...task, id: 'main' }]);
  await b.tasks([{ ...task, id: 'main' }]);
  showTabs(w, ['Alpha', 'Beta', 'Gamma'], 'Alpha');
  assert.deepEqual(lastPosted(w).chats, [{ id: 'claude-a', title: 'Alpha', front: true }, { id: 'claude-b', title: 'Beta', front: undefined }, { id: undefined, title: 'Gamma', front: undefined }]);
  assert.equal(w.view.title, 'Alpha');
  w.view.webview.receive({ type: 'scope', filter: 'claude-b' }); // Beta picked with its button
  assert.equal(w.view.title, 'Beta');
  w.view.webview.receive({ type: 'scope', filter: null }); // All
  assert.equal(w.view.title, 'Alpha');
});

test('a page tab dragged out of the pane opens beside it', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  await claude.state([page('p', 'A', '<p>1</p>')]);
  w.view.webview.receive({ type: 'openInEditor', sessionId: 's', paneId: 'p', beside: true });
  assert.equal(w.panels.length, 1);
  assert.equal(w.panels[0].column, vscode.ViewColumn.Beside);
});

test('the theme setting reaches the views, and the tab icon follows the setting', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  await claude.state([page('p', 'A', '<p>1</p>')]);
  w.view.webview.receive({ type: 'openInEditor', sessionId: 's', paneId: 'p' });
  w.panels[0].webview.receive({ type: 'ready' });
  assert.equal(w.panels[0].webview.posted.at(-1).theme, 'auto');
  assert.match(w.view.iconPath.fsPath, /tab-icons.panel\.svg$/);

  w.settings.theme = 'light';
  w.settings.tabIcon = 'builtin:star';
  w.configChanged({ affectsConfiguration: (k) => 'claudeSidePanel.theme'.startsWith(k) || 'claudeSidePanel.tabIcon'.startsWith(k) });
  assert.deepEqual(w.view.webview.posted.at(-1), { type: 'theme', theme: 'light' });
  assert.deepEqual(w.panels[0].webview.posted.at(-1), { type: 'theme', theme: 'light' });
  assert.match(w.view.iconPath.fsPath, /star\.svg$/);
  assert.match(w.panels[0].iconPath.fsPath, /star\.svg$/);

  w.settings.tabIcon = String.raw`\\host\share\x.png`; // A network path is never looked at
  w.configChanged({ affectsConfiguration: (k) => 'claudeSidePanel.tabIcon'.startsWith(k) });
  assert.match(w.view.iconPath.fsPath, /panel\.svg$/);

  w.settings.theme = 'purple'; // Unknown values fall back
  w.settings.tabIcon = path.join(home, 'missing.png');
  w.configChanged({ affectsConfiguration: (k) => 'claudeSidePanel.theme'.startsWith(k) || 'claudeSidePanel.tabIcon'.startsWith(k) });
  assert.deepEqual(w.view.webview.posted.at(-1), { type: 'theme', theme: 'auto' });
  assert.match(w.view.iconPath.fsPath, /panel\.svg$/);
});

// ---- The tabs of each chat across views and id changes ----

/** Sends a Claude Code hook event, as hook.js does */
async function sendHook(activity) {
  const dir = path.join(process.env.CLAUDE_SIDE_PANEL_HOME, 'instances');
  const { port, token } = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write(`${JSON.stringify({ type: 'log', token, activity })}\n`);
  await wait();
  socket.destroy();
}

test('a chat taken out keeps its own view after /clear, and goes back to the pane with its tabs', async () => {
  const w = await openWindow();
  const a = await connect('a', home, { claudeSessionId: 'claude-a', claudePid: 111, since: Date.now() });
  await a.tasks([{ ...task, id: 'main' }]);
  w.view.webview.receive({ type: 'detachChat', chatId: 'claude-a', title: 'Alpha', view: { active: 'progress' } });
  const [own] = w.chatPanels;
  own.webview.receive({ type: 'ready' });
  assert.deepEqual(own.webview.posted.at(-1).startView, { active: 'progress', split: undefined }); // Opens on the tabs it had in the pane
  own.webview.receive({ type: 'active', tab: 'progress', view: { active: 'progress', split: { key: 'progress', side: 'right', ratio: 0.4 } } });

  await sendHook({ session: 'claude-a2', kind: 'start', pid: 111, at: Date.now(), cwd: home }); // /clear
  assert.deepEqual(own.webview.posted.find((m) => m.type === 'rekey')?.chats, { 'claude-a': 'claude-a2' });
  const ownLast = own.webview.posted.filter((m) => m.sessions).at(-1);
  assert.equal(ownLast.lock, 'claude-a2'); // Still the view of the chat
  assert.equal(ownLast.startView, undefined); // Only when it opens
  assert.deepEqual(w.view.webview.posted.filter((m) => m.sessions).at(-1).detached, ['claude-a2']); // The pane still leaves it out

  own.close();
  const back = w.view.webview.posted.find((m) => m.type === 'chatView');
  assert.equal(back?.chat, 'claude-a2');
  assert.deepEqual(back?.view.split, { key: 'progress', side: 'right', ratio: 0.4 });
  assert.deepEqual(w.view.webview.posted.filter((m) => m.sessions).at(-1).detached, []);
});

test('looking at Progress while the pane shows one chat leaves the updates of the other chats unseen', async () => {
  const w = await openWindow();
  transcript('claude-a', 'Alpha');
  transcript('claude-b', 'Beta');
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  const b = await connect('b', home, { claudeSessionId: 'claude-b' });
  await a.tasks([{ ...task, id: 'main' }]);
  await b.tasks([{ ...task, id: 'main' }]);
  showTabs(w, ['Alpha', 'Beta'], 'Alpha');
  w.view.webview.receive({ type: 'scope', filter: 'claude-a' });
  w.view.webview.receive({ type: 'active', tab: 'progress' });
  await a.tasks([{ ...task, id: 'main', done: 3 }]);
  await b.tasks([{ ...task, id: 'main', done: 3 }]);
  w.view.webview.receive({ type: 'active', tab: 'progress' }); // Sees Alpha's progress only
  w.setVisible(false);
  let last = w.view.webview.posted.filter((m) => m.sessions).at(-1);
  assert.deepEqual(last.owners, { progress: ['b'] }); // Beta's update is still to be seen
  assert.equal(w.view.title, '● Alpha');
  w.setVisible(true);
  w.view.webview.receive({ type: 'scope', filter: null }); // All chats
  w.view.webview.receive({ type: 'active', tab: 'progress' });
  w.setVisible(false);
  last = w.view.webview.posted.filter((m) => m.sessions).at(-1);
  assert.deepEqual(last.unseen, []);
});

test('a page shown again by a new session is carried over in the views', async () => {
  const w = await openWindow();
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  await a.ask([], [page('p', 'P', '<p>1</p>')]);
  w.view.webview.receive({ type: 'active', tab: 'a/p' });
  await a.end();
  const a2 = await connect('a2', home, { claudeSessionId: 'claude-a' });
  await a2.ask([], [page('p', 'P', '<p>2</p>')]);
  assert.deepEqual(w.view.webview.posted.find((m) => m.type === 'rekey')?.pages, { 'a/p': 'a2/p' });
  w.setVisible(false);
  w.setVisible(true);
  assert.equal(w.view.webview.posted.filter((m) => m.sessions).at(-1).startTab, undefined);
});

test('an ended session of the same chat does not stop its views from following /clear', async () => {
  const w = await openWindow();
  const old = await connect('old', home, { claudeSessionId: 'claude-a' });
  await old.ask([], [page('o', 'O', '<p>o</p>')]);
  await old.end(); // Kept for its page, still under the old id
  const a = await connect('a', home, { claudeSessionId: 'claude-a', claudePid: 111, since: Date.now() });
  await a.tasks([{ ...task, id: 'main' }]);
  w.view.webview.receive({ type: 'detachChat', chatId: 'claude-a', title: 'Alpha' });
  const [own] = w.chatPanels;
  own.webview.receive({ type: 'ready' });
  await sendHook({ session: 'claude-a2', kind: 'start', pid: 111, at: Date.now(), cwd: home });
  assert.deepEqual(own.webview.posted.find((m) => m.type === 'rekey')?.chats, { 'claude-a': 'claude-a2' });
  assert.equal(own.webview.posted.filter((m) => m.sessions).at(-1).lock, 'claude-a2');
});

test('a chat that goes on as one that has a view of its own already leaves both views as they are', async () => {
  const w = await openWindow();
  const a = await connect('a', home, { claudeSessionId: 'claude-a', claudePid: 111, since: Date.now() });
  const b = await connect('b', home, { claudeSessionId: 'claude-b' });
  await a.tasks([{ ...task, id: 'main' }]);
  await b.tasks([{ ...task, id: 'main' }]);
  w.view.webview.receive({ type: 'detachChat', chatId: 'claude-a', title: 'Alpha' });
  w.view.webview.receive({ type: 'detachChat', chatId: 'claude-b', title: 'Beta' });
  const [ownA, ownB] = w.chatPanels;
  ownA.webview.receive({ type: 'ready' });
  ownB.webview.receive({ type: 'ready' });
  await sendHook({ session: 'claude-b', kind: 'start', pid: 111, at: Date.now(), cwd: home }); // /resume into Beta
  assert.equal(ownA.webview.posted.some((m) => m.type === 'rekey' && m.chats['claude-a']), false);
  assert.equal(ownA.webview.posted.filter((m) => m.sessions).at(-1).lock, 'claude-a');
});

test('what was entered in a page goes on with it when a new session shows it again', async () => {
  const w = await openWindow();
  const a = await connect('a', home, { claudeSessionId: 'claude-a' });
  await a.ask([], [page('p', 'P', '<input>')]);
  const state = { hash: 'h', at: Date.now(), fields: '{"0":"typed"}' };
  w.view.webview.receive({ type: 'pageState', key: 'a/p', state });
  await a.end();
  const a2 = await connect('a2', home, { claudeSessionId: 'claude-a' });
  await a2.ask([], [page('p', 'P', '<input>')]);
  assert.deepEqual(w.view.webview.posted.filter((m) => m.sessions).at(-1).states['a2/p']?.fields, '{"0":"typed"}');
});

test('the history keeps what was shown after it is gone: page versions, progress, answers and messages', async () => {
  const first = await openWindow();
  const claude = await connect('s', undefined, { claudeSessionId: '11111111-1111-1111-1111-111111111111' });
  const question = { id: 'q1', text: 'Which one?', options: [{ label: 'A' }, { label: 'B' }], multiple: false };
  await claude.send({ type: 'state', state: {
    tasks: [{ ...task, id: 'main', title: 'Plan', steps: ['one', 'two', 'three', 'four'] }],
    panes: [page('p', 'Page', 'v1')], questions: [question], notes: [{ id: 'n1', text: 'hurry up', delivered: false }],
  } });
  first.view.webview.receive({ type: 'answer', sessionId: 's', questionId: 'q1', answer: { choices: ['B'] } });
  await claude.send({ type: 'state', state: { tasks: [], panes: [page('p', 'Page', 'v2')], questions: [], notes: [] } });
  await claude.end();
  first.close();

  const second = await openWindow();
  second.view.webview.receive({ type: 'dismiss', sessionId: 's', paneId: 'p' });
  const { history } = second.view.webview.posted.filter((m) => m.history).at(-1);
  const of = (kind) => history.entries.filter((e) => e.kind === kind);
  assert.deepEqual(of('page').map((e) => [e.title, e.live]), [['Page', false], ['Page', false]]);
  assert.deepEqual(of('task')[0].task.steps, ['one', 'two', 'three', 'four']);
  assert.deepEqual(of('question')[0].answer, { choices: ['B'] });
  assert.equal(of('note')[0].title, 'hurry up');
  assert.ok(history.entries.every((e) => e.chat === '11111111-1111-1111-1111-111111111111'));

  // Each version of the page opens as it was
  for (const entry of of('page')) second.view.webview.receive({ type: 'openHistory', id: entry.id });
  assert.equal(second.panels.length, 2);
  const shown = second.panels.map((p) => { p.webview.receive({ type: 'ready' }); return p.webview.posted.at(-1); });
  assert.deepEqual(shown.map((m) => m.sessions[0].panes[0].html).sort(), ['v1', 'v2']);
  assert.ok(shown.every((m) => m.editorKey.startsWith('history/')));

  // An editor of an old version comes back after a reload (once it is not open any more)
  second.panels.forEach((p) => p.close());
  const panel = fakePanel('');
  await second.serializers['claudeSidePanel.html'].deserializeWebviewPanel(panel, { editorKey: shown[0].editorKey });
  assert.ok(!panel.disposed);

  second.answer = '消す';
  await second.commands['claudeSidePanel.clearHistory']();
  assert.deepEqual(second.view.webview.posted.filter((m) => m.history).at(-1).history.entries, []);
});

test('pages saved before there was a history are taken over into it', async () => {
  const first = await openWindow();
  const claude = await connect('s');
  await claude.state([page('p', 'Old', 'o')]);
  await claude.end();
  first.close();
  fs.rmSync(path.join(home, 'storage', 'history.json'));
  fs.rmSync(path.join(home, 'storage', 'history'), { recursive: true });

  const second = await openWindow();
  const { history } = second.view.webview.posted.filter((m) => m.history).at(-1);
  assert.deepEqual(history.entries.map((e) => [e.kind, e.title]), [['page', 'Old']]);
});

test('the history keeps the latest versions of a page, sends itself only when it changed, and survives a broken file', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  for (let i = 1; i <= 12; i++) await claude.state([page('p', 'Board', `v${i}`)]);
  const sent = () => w.view.webview.posted.filter((m) => m.history).at(-1).history;
  assert.equal(sent().entries.length, 10);
  assert.equal(fs.readdirSync(path.join(home, 'storage', 'history')).length, 10);

  w.view.setVisible(true);
  assert.equal(w.view.webview.posted.at(-1).history, undefined); // Nothing changed since the last one
  w.view.webview.receive({ type: 'ready' }); // A view made again has nothing yet
  assert.equal(w.view.webview.posted.at(-1).history.entries.length, 10);
  await claude.end();
  w.close();

  const file = path.join(home, 'storage', 'history.json');
  fs.writeFileSync(file, '{broken');
  const again = await openWindow();
  assert.equal(fs.readFileSync(`${file}.broken`, 'utf8'), '{broken');
  assert.equal(again.view.webview.posted.filter((m) => m.history).at(-1).history.entries.length, 1); // The saved page is taken over again

  again.answer = '消す';
  await again.commands['claudeSidePanel.clearHistory']();
  assert.ok(!fs.existsSync(`${file}.broken`));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).chats, {});
});

test('an answer is in the history as soon as the question is gone', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  await claude.ask([{ id: 'q1', text: 'Which?', options: [{ label: 'A' }], multiple: false }]);
  const from = w.view.webview.posted.length;
  w.view.webview.receive({ type: 'answer', sessionId: 's', questionId: 'q1', answer: { choices: ['A'] } });
  const first = w.view.webview.posted.slice(from).find((m) => m.history);
  assert.deepEqual(first.history.entries[0].answer, { choices: ['A'] });
});

test('a finished entry can be deleted from the history and stays deleted; its file can be shown', async () => {
  const w = await openWindow();
  const claude = await connect('s');
  const entries = () => w.view.webview.posted.filter((m) => m.history).at(-1).history.entries;
  const send = (tasks, panes) => claude.send({ type: 'state', state: { tasks, panes, questions: [], notes: [] } });
  const running = { ...task, id: 'main', title: 'running' };
  const done = { ...task, id: 'sub', title: 'done', done: 4, state: 'done' };
  await send([running, done], [page('p', 'Shown', 'v1')]);
  await send([running, done], [page('p', 'Shown', 'v2')]);
  const find = (title, live) => entries().find((e) => e.title === title && (live === undefined || e.live === live));
  const remove = (id) => w.view.webview.receive({ type: 'deleteHistory', id });

  // What is still going on stays
  remove(find('running').id);
  remove(find('Shown', true).id);
  assert.equal(entries().length, 4);

  const old = find('Shown', false).id;
  w.view.webview.receive({ type: 'historyFile', id: old });
  assert.ok(w.executed.includes('revealFileInOS'));
  w.view.webview.receive({ type: 'historyFile' });
  assert.ok(w.opened.at(-1).fsPath.endsWith('history.json'));

  remove(old);
  remove(find('done').id);
  assert.deepEqual(entries().map((e) => e.title).sort(), ['Shown', 'running']);
  assert.ok(!fs.existsSync(path.join(home, 'storage', 'history', `${old}.html`)));
  await send([{ ...running, done: 3 }, done], [page('p', 'Shown', 'v2')]); // Still on screen: not recorded again
  assert.equal(entries().length, 2);
  await claude.end();
  w.close();

  const again = await openWindow();
  assert.equal(again.view.webview.posted.filter((m) => m.history).at(-1).history.entries.length, 2);
});

test('the settings screen reads and saves the settings and the custom prompt', async () => {
  const w = await openWindow();
  const last = () => w.view.webview.posted.filter((m) => m.type === 'settings').at(-1);
  w.view.webview.receive({ type: 'getSettings' });
  assert.equal(last().prompt, '');
  assert.equal(last().values.autoReveal, true);

  w.view.webview.receive({ type: 'setSetting', key: 'autoReveal', value: false });
  w.view.webview.receive({ type: 'setSetting', key: 'tabIcon', value: 'x' }); // Not one the screen may change
  w.view.webview.receive({ type: 'setSetting', key: 'theme', value: 'pink' });
  await wait();
  assert.equal(w.settings.autoReveal, false);
  assert.equal(w.settings.tabIcon, undefined);
  assert.equal(w.settings.theme, undefined);
  assert.equal(last().values.autoReveal, false);

  w.view.webview.receive({ type: 'savePrompt', text: '- short titles' });
  assert.equal(last().saved, true);
  assert.equal(fs.readFileSync(path.join(home, 'side-panel-instructions.md'), 'utf8'), '- short titles');
  w.view.webview.receive({ type: 'savePrompt', text: 'x'.repeat(20_001) });
  assert.equal(last().saved, false);
  assert.equal(last().prompt, '- short titles');
});

test('terminals of the window get its id, so a claude started there finds this window', async () => {
  const w = await openWindow({ pane: false });
  assert.deepEqual(w.terminalEnv, { CLAUDE_SIDE_PANEL_INSTANCE: String(process.pid) });
});

test('a custom prompt changed elsewhere is not overwritten', async () => {
  const w = await openWindow();
  const last = () => w.view.webview.posted.filter((m) => m.type === 'settings').at(-1);
  const file = path.join(home, 'side-panel-instructions.md');
  fs.writeFileSync(file, 'one\r\ntwo');
  w.view.webview.receive({ type: 'getSettings' });
  assert.equal(last().prompt, 'one\ntwo');

  fs.writeFileSync(file, 'edited in the editor');
  w.promptChanged();
  assert.equal(last().prompt, 'edited in the editor');
  w.view.webview.receive({ type: 'savePrompt', text: 'mine', base: 'one\ntwo' });
  assert.equal(last().saved, 'conflict');
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited in the editor');
  w.view.webview.receive({ type: 'savePrompt', text: 'mine', base: 'edited in the editor' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'mine');
});

