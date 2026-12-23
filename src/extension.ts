import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Bridge, type Session } from './bridge';
import { Titles } from './chats';
import { ChatFollower } from './follow';
import { dataDir } from './discovery';
import { HtmlEditors } from './editors';
import { language, t } from './i18n';
import { instructionsFile, REPLACE_MARK } from './instructions';
import { resolveFileLink } from './links';
import type { Action } from './messages';
import { Notifier, questionTab } from './notifier';
import { fileKey, PageMenu, pickFile, readFilePage } from './pages';
import { Pane } from './pane';
import type { Part } from './parts';
import { plain } from './plain';
import {
  findClaude,
  anyHooks,
  hasHooks,
  installHook,
  installServer,
  isRegistered,
  migrateHooks,
  PERMISSION_RULE,
  register,
  serverConfig,
  setHooks,
  setPermission,
  settledStatus,
  unregister,
  UnsupportedPathError,
} from './registration';
import { INSTRUCTIONS } from './server/tools';
import { History, HISTORY_SESSION } from './history';
import { changeSetting, readSettings, savePrompt } from './settings';
import { pageKey, Store } from './store';
import { Activity } from './activity';
import { appearance, chooseTabIcon } from './appearance';

const ASK_KEY = 'claudeSidePanel.dontAskToConnect';
/** Which session each Claude Code process is in (see Bridge.adopt) */
const PROCESSES_KEY = 'claudeSidePanel.processes';
/** How often a window that gets focus re-reads Claude's settings to show whether it is connected */
const FOCUS_REFRESH_MS = 15_000;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const loadHtml = () =>
    fs.readFileSync(context.asAbsolutePath('media/pane.html'), 'utf8').replace('<html lang="ja">', `<html lang="${language()}">`);
  const folders = () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);

  const onAction = (action: Action): void => {
    switch (action.type) {
      case 'dismiss':
        return bridge.dismiss(action.sessionId, action);
      case 'answer':
        return bridge.answer(action.sessionId, action.questionId, action.answer, (sent) => history.answered(action.questionId, sent));
      case 'deleteHistory':
        history.delete(action.id);
        return view.refresh();
      case 'historyFile': {
        const file = history.file(action.id);
        if (!file) return void vscode.window.showWarningMessage(t('履歴のファイルがありません。', 'There is no history file.'));
        // A page is shown in its folder (its file name says nothing), the index opens as text
        if (file.endsWith('.html')) return void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
        return void vscode.window.showTextDocument(vscode.Uri.file(file));
      }
      case 'getSettings':
        return view.postSettings(readSettings());
      case 'setSetting':
        return void changeSetting(action.key, action.value).then(
          () => view.postSettings(readSettings()),
          (e) => {
            void vscode.window.showErrorMessage(plain(`Side Panel: ${(e as Error).message}`));
            view.postSettings(readSettings()); // Back to what is in effect
          });
      case 'savePrompt': {
        const saved = savePrompt(action.text, action.base);
        return view.postSettings(readSettings(saved));
      }
      case 'openPrompt':
        return void vscode.commands.executeCommand('claudeSidePanel.editInstructions');
      case 'openHistory': {
        const pane = history.page(action.id);
        if (pane) editors.show(pageKey(HISTORY_SESSION, pane.id), pane);
        else void vscode.window.showWarningMessage(t('このページは履歴から消えています。', 'This page is no longer in the history.'));
        return;
      }
      case 'note':
        return bridge.note(action.sessionId, action.text);
      case 'openLink':
        return void openLink(action.href, action.beside, folders());
      case 'pageMenu':
        return void pageMenu.show(pageKey(action.sessionId, action.paneId), action.doc, action.background);
      case 'pageState':
        return store.setState(action.key, action.state);
      case 'connect':
        return void vscode.commands.executeCommand('claudeSidePanel.connect');
      case 'chooseTabIcon':
        return void vscode.commands.executeCommand('claudeSidePanel.chooseTabIcon');
      case 'startActivity':
        return void vscode.commands.executeCommand('claudeSidePanel.startActivity');
      case 'stopActivity':
        return void vscode.commands.executeCommand('claudeSidePanel.stopActivity');
      case 'openInEditor': {
        const { sessionId, paneId } = action;
        const pane = bridge.list().find((s) => s.id === sessionId)?.panes.find((p) => p.id === paneId);
        if (pane) editors.show(pageKey(sessionId, paneId), pane, action.beside === true);
      }
    }
  };
  const loadPart = (part: Part) =>
    fs.readFileSync(context.asAbsolutePath(part === 'charts' ? 'media/charts.js' : 'dist/mermaid.js'), 'utf8');
  const states = (keys: Iterable<string>) => store.statesFor(keys);
  const view = new Pane(loadHtml, loadPart, onAction, states, {
    revision: () => history.revision,
    list: (chat) => ({ entries: history.list(chat), chats: history.chats() }),
  });
  const storage = (context.storageUri ?? vscode.Uri.joinPath(context.globalStorageUri, 'no-folder')).fsPath;
  const store = new Store(storage, context.storageUri !== undefined); // Windows with no folder share one folder: keep their pages in memory
  const history = new History(storage);
  if (history.fresh) { // The pages saved before there was a history
    for (const page of store.history().reverse()) {
      const pane = store.read(page.key);
      if (pane) history.adopt(pane, page.updatedAt);
    }
  }
  try {
    fs.rmSync(path.join(storage, 'log.json'), { force: true }); // The work log of earlier versions was removed
  } catch {
    // Locked or read-only: leave it. It is never read again
  }
  const showHooks = () => view.setHooks(hasHooks());
  const activity = new Activity();
  // While any subagent row exists, refresh once a minute so a lost stop or an expired "done" row does not stay on screen
  let rowTimer: NodeJS.Timeout | undefined;
  const showActivity = () => {
    const all = activity.list();
    // Hiding only changes what is shown. The hook events are still recorded, so turning it on again shows the current state
    const show = vscode.workspace.getConfiguration('claudeSidePanel').get('showSubagents', true);
    view.setShowSubagents(show);
    const list = show
      ? all
      : all.map((a) => ({ ...a, agents: 0, moreAgents: 0, subagents: [] }));
    view.setActivity(list);
    notifier.setActivity(list);
    const rows = list.some((a) => a.subagents.length > 0);
    if (rows && !rowTimer) rowTimer = setInterval(showActivity, 60_000);
    else if (!rows && rowTimer) {
      clearInterval(rowTimer);
      rowTimer = undefined;
    }
  };
  const readPage = (key: string) => {
    try {
      if (key.startsWith(`${HISTORY_SESSION}/`)) return history.page(key.slice(HISTORY_SESSION.length + 1));
      return readFilePage(key) ?? store.read(key);
    } catch {
      return undefined; // e.g. a file that has been deleted
    }
  };
  const editors = new HtmlEditors(loadHtml, loadPart, readPage, onAction, states);
  const pageMenu = new PageMenu(readPage, store.browserFile);
  const notifier = new Notifier(view, editors, (tab, sessionId) => view.show(tab, vscode.ViewColumn.Beside, false, sessionId));
  view.onSeen = (tab) => notifier.seen(tab);
  view.onPagesMoved = (moved) => store.copyStates(moved);
  const showAppearance = () => {
    const current = appearance(context.extensionUri);
    view.setAppearance(current);
    editors.setAppearance(current);
  };
  showAppearance();

  const titles = new Titles();
  const follower = new ChatFollower(
    titles,
    () => new Set([...bridge.list().flatMap((s) => s.claudeSessionId ?? []), ...activity.list().map((a) => a.session)]),
    (chat) => {
      view.setChat(chat);
      if (chat && history.nameChats(chat.chats?.length ? chat.chats : [chat])) view.refresh();
    },
    (name) => {
      view.setChatName(name);
      void context.workspaceState.update('chatName', name);
    },
    context.workspaceState.get<string>('chatName'),
  );
  context.subscriptions.push(follower);
  view.setChatName(context.workspaceState.get<string>('chatName'));

  const seen = new Set<string>();
  process.env.CLAUDE_SIDE_PANEL_INSTANCE = String(process.pid); // A Claude started from this window (it inherits this) finds its way back to it
  // The integrated terminals of this window too (new ones; the value is replaced at every start, as the process id changes)
  context.environmentVariableCollection.replace('CLAUDE_SIDE_PANEL_INSTANCE', String(process.pid));
  const bridge = new Bridge((sessions) => {
    try {
      history.record(sessions); // First: the views get it with the content
    } catch (e) {
      console.error('Side Panel: could not record the history', e); // keep showing anyway
    }
    view.update(sessions);
    editors.update(sessions);
    notifier.update(sessions);
    follower.refresh();
    try {
      store.save(sessions);
    } catch (e) {
      console.error('Side Panel: could not save the displayed content', e); // keep showing anyway
    }

    // Open the pane only when a new task or HTML appears (not on every update).
    // If the pane is already open, don't open it again (a new question only brings it to the front).
    let isNew = false;
    let asks = false;
    const ownAsks: Session[] = []; // Questions in chats that have a Side Panel of their own
    for (const s of sessions) {
      let asked = false;
      const keys = s.panes.map((p) => `pane:${pageKey(s.id, p.id)}`);
      keys.push(...s.tasks.map((x) => `task:${s.id}:${x.id}:${x.startedAt}`));
      for (const q of s.questions) {
        const key = `question:${q.id}`;
        if (!seen.has(key) && !editors.isWatching(questionTab(s, q.paneId))) asked = true;
        keys.push(key);
      }
      const fresh = s.connected && keys.some((k) => !seen.has(k));
      if (view.hasOwnView(s)) {
        if (fresh && asked) ownAsks.push(s); // The pane leaves this chat out: do not open it for the chat
      } else {
        if (fresh) isNew = true;
        if (asked) asks = true;
      }
      keys.forEach((k) => seen.add(k));
    }
    if (!vscode.workspace.getConfiguration('claudeSidePanel').get('autoReveal', true)) return;
    ownAsks.forEach((s) => view.revealOwn(s));
    if (!isNew) return;
    if (view.isOpen) {
      if (asks) view.revealEditor();
    } else {
      view.show(undefined, vscode.ViewColumn.Beside, true);
    }
  }, (event) => {
    titles.note(event.session, event.transcript);
    bridge.adopt(event);
    if (activity.add(event)) showActivity();
    follower.refresh();
  });
  editors.onSeen = (key) => view.markSeen(key);
  bridge.seed(context.workspaceState.get(PROCESSES_KEY));
  bridge.onProcesses = (processes) => void context.workspaceState.update(PROCESSES_KEY, processes);
  bridge.restore(store.load());

  // Notifications hide quickly, so while not connected keep a way to connect in the status bar and the pane
  const connectItem = vscode.window.createStatusBarItem('claudeSidePanel.connect', vscode.StatusBarAlignment.Left, 0);
  connectItem.name = t('Side Panel: 接続', 'Side Panel: Connect');
  connectItem.text = t('$(plug) Side Panel: 未接続', '$(plug) Side Panel: Not connected');
  connectItem.tooltip = t('クリックして Claude Code に接続', 'Click to connect to Claude Code');
  connectItem.command = 'claudeSidePanel.connect';
  let lastRefresh = 0;
  const refreshConnection = () => {
    const registered = isRegistered();
    view.setRegistered(registered);
    showHooks();
    if (registered || context.globalState.get(ASK_KEY)) connectItem.hide();
    else connectItem.show();
  };
  refreshConnection();

  follower.check();
  try {
    await bridge.start(folders());
  } catch (e) {
    // Without it Claude cannot reach the window, but the commands, the history and the saved pages still work
    console.error('Side Panel: could not start the connection', e);
    void vscode.window.showErrorMessage(t(`Side Panel: Claude と通信する準備ができませんでした: ${(e as Error).message}`, `Side Panel: could not start listening for Claude: ${(e as Error).message}`));
  }

  // The instructions file edited elsewhere shows on an open settings screen
  const prompt = instructionsFile();
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.dirname(prompt)), path.basename(prompt)));
  const showPrompt = () => view.postSettings(readSettings());
  context.subscriptions.push(watcher, watcher.onDidChange(showPrompt), watcher.onDidCreate(showPrompt), watcher.onDidDelete(showPrompt));

  context.subscriptions.push(
    { dispose: () => clearInterval(rowTimer) },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeSidePanel')) view.postSettings(readSettings());
      if (e.affectsConfiguration('claudeSidePanel.showSubagents')) showActivity();
      if (e.affectsConfiguration('claudeSidePanel.followActiveChat')) follower.check();
      if (e.affectsConfiguration('claudeSidePanel.theme') || e.affectsConfiguration('claudeSidePanel.tabIcon')) showAppearance();
    }),
    bridge,
    { dispose: () => store.flush() }, // write out the input state
    { dispose: () => history.flush() },
    notifier,
    connectItem,
    // Reflect connecting or disconnecting done in another window
    vscode.window.onDidChangeWindowState((state) => {
      // It reads Claude's settings files, which can be large: not at every focus
      if (!state.focused || Date.now() - lastRefresh < FOCUS_REFRESH_MS) return;
      lastRefresh = Date.now();
      refreshConnection();
    }),
    view.register(),
    editors.register(),
    pageMenu.register(),
    vscode.commands.registerCommand('claudeSidePanel.pageMenu', () => editors.requestMenu()),
    vscode.commands.registerCommand('claudeSidePanel.showFile', (uri?: unknown) => showFile(uri, editors)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      try {
        bridge.setWorkspaceFolders(folders());
      } catch (e) {
        console.error('Side Panel: could not update the folders of this window', e);
      }
    }),
    vscode.commands.registerCommand('claudeSidePanel.show', (tab?: unknown, reveal?: unknown) =>
      view.show(typeof tab === 'string' ? tab : undefined, undefined, false, typeof reveal === 'string' ? reveal : undefined)),
    // The button at the top right of the Claude Code tab. Opens beside it so it can be viewed next to the chat
    vscode.commands.registerCommand('claudeSidePanel.openBeside', () => view.show(undefined, vscode.ViewColumn.Beside)),
    vscode.commands.registerCommand('claudeSidePanel.history', () => openFromHistory(history, editors)),
    vscode.commands.registerCommand('claudeSidePanel.clearHistory', () => clearHistory(store, () => {
      history.clear(bridge.list());
      view.refresh();
    })),
    vscode.commands.registerCommand('claudeSidePanel.chooseTabIcon', () => chooseTabIcon(context.extensionUri)),
    vscode.commands.registerCommand('claudeSidePanel.startActivity', () => startActivity(context).then(showHooks)),
    vscode.commands.registerCommand('claudeSidePanel.stopActivity', () => stopActivity().then(showHooks)),
    vscode.commands.registerCommand('claudeSidePanel.editInstructions', () => editInstructions()),
    vscode.commands.registerCommand('claudeSidePanel.connect', () => connect(context).then(refreshConnection)),
    vscode.commands.registerCommand('claudeSidePanel.disconnect', () => disconnect().then(refreshConnection)),
  );

  if (context.extensionMode !== vscode.ExtensionMode.Test) void checkConnection(context).then(refreshConnection);
}

async function showFile(uri: unknown, editors: HtmlEditors): Promise<void> {
  const file = await pickFile(uri);
  if (!file) return;
  try {
    editors.show(fileKey(file), readFilePage(fileKey(file))!);
  } catch (e) {
    void vscode.window.showErrorMessage(plain(`Side Panel: ${(e as Error).message}`));
  }
}

async function openFromHistory(history: History, editors: HtmlEditors): Promise<void> {
  const items = history.list().filter((e) => e.kind === 'page').map((page) => ({
    label: page.title,
    description: new Date(page.at).toLocaleString(),
    id: page.id,
  }));
  if (items.length === 0) {
    void vscode.window.showInformationMessage(t('保存されたページはまだありません。', 'No saved pages yet.'));
    return;
  }
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: t('開くページを選んでください（エディターで開きます）', 'Pick a page to open in the editor'),
    matchOnDescription: true,
  });
  const pane = picked && history.page(picked.id);
  if (pane) editors.show(pageKey(HISTORY_SESSION, pane.id), pane);
}

async function startActivity(context: vscode.ExtensionContext): Promise<void> {
  const start = t('始める', 'Start');
  const answer = await vscode.window.showInformationMessage(
    t('Claude の状況の表示を始めますか？', 'Start showing what Claude is doing?'),
    {
      modal: true,
      detail: t(
        'Claude Code のユーザー設定（settings.json）にフックを追加します。Claude の今の状況（考え中、実行中のツール、許可待ち、サブエージェント、トークン数）をステータスバーと「進捗」タブに出します。フックが受け取るのは、ツールの名前と短い説明、サブエージェントの種類と短い説明、セッションの作業フォルダーなどです。プロンプトや返答は受け取りません。会話の記録のファイルの場所と Claude Code のプロセス ID も渡します。トークン数は、会話の記録のファイルから数えます。また、前面のチャットに合わせた表示（設定 claudeSidePanel.followActiveChat）のために、Side Panel は会話の記録のファイルの末尾（最大 256 KiB）を読み、セッションの題名だけをメモリーに保持します。どれもこのパソコンの中だけで使い、Claude には送りません。',
        'This adds hooks to your Claude Code user settings (settings.json). Claude\'s current activity (thinking, running tool, waiting for permission, subagents, context size) appears in the status bar and the Progress tab. The hooks receive tool names and short descriptions, subagent types and short descriptions, and the session\'s working folder; prompts and replies are not passed on. They also pass the path of the conversation transcript and the Claude Code process id. Context size is counted from the transcript. To follow the chat in front (setting claudeSidePanel.followActiveChat), Side Panel also reads the end of transcript files (at most 256 KiB) and keeps only the session titles in memory. All of it stays on this computer and nothing is sent to Claude.',
      ),
    },
    start,
  );
  if (answer !== start) return;
  try {
    installHook(context.asAbsolutePath('dist/hook.js'));
    setHooks(true);
  } catch (e) {
    const message = e instanceof UnsupportedPathError ? unsupportedPath(e.folder) : (e as Error).message;
    void vscode.window.showErrorMessage(plain(`Side Panel: ${message}`));
  }
}

const unsupportedPath = (folder: string) =>
  t(
    `フォルダー ${folder} のパスに $、\`、二重引用符、2 つ以上の % が含まれているか、ネットワーク (UNC) パスのため、フックを設定できません。`,
    `The hooks cannot be set up because the path of the folder ${folder} contains $, \`, a double quote or two or more % signs, or is a network (UNC) path.`,
  );

async function stopActivity(): Promise<void> {
  try {
    setHooks(false);
  } catch (e) {
    void vscode.window.showErrorMessage(plain(`Side Panel: ${(e as Error).message}`));
  }
}

/** On first open, create a template with how-to-write help and the built-in instructions in comments */
async function editInstructions(): Promise<void> {
  const file = instructionsFile();
  try {
    if (!fs.existsSync(file)) {
      const help = t(
        `Side Panel の使い方について、Claude への指示をここに書きます。
Claude Code の新しいセッションから効きます。このようなコメントは Claude に渡しません。

書いた文は、下にある組み込みの指示の後ろに足され、組み込みより優先されます。
組み込みの指示を丸ごと置き換えるには、コメントの外の最初の行を次の印にします。
${REPLACE_MARK}

例:
- ページの見出しは短くする
- 図は自分から出さず、頼んだときだけ出す`,
        `Write instructions to Claude about using Side Panel here.
They take effect from the next Claude Code session. Comments like this one are not given to Claude.

What you write is added after the built-in instructions below and takes precedence over them.
To replace the built-in instructions entirely, make this mark the first line outside comments:
${REPLACE_MARK}

Examples:
- Keep page headings short
- Do not draw diagrams unless I ask`,
      );
      const builtIn = t('組み込みの指示（参考。この版のもの）', 'Built-in instructions (for reference; this version)');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `<!--\n${help}\n-->\n\n\n\n<!--\n${builtIn}:\n\n${INSTRUCTIONS}\n-->\n`, { flag: 'wx' });
    }
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)));
  } catch (e) {
    void vscode.window.showErrorMessage(plain(`Side Panel: ${(e as Error).message}`));
  }
}

async function clearHistory(store: Store, clearRecord: () => void): Promise<void> {
  const clear = t('消す', 'Delete');
  const answer = await vscode.window.showWarningMessage(
    t('このワークスペースの履歴（過去のページ、進捗、質問と回答、メッセージ）を消しますか？ペインに表示中のものは残ります。', 'Delete the history of this workspace (past pages, progress, questions and answers, messages)? What the pane shows now stays.'),
    { modal: true },
    clear,
  );
  if (answer !== clear) return;
  store.clearHistory();
  clearRecord();
}

/** A link in a page Claude wrote. Only files in the workspace, and web pages after confirmation, can be opened. */
async function openLink(href: string, beside: boolean, folders: string[]): Promise<void> {
  if (/^https?:/i.test(href)) {
    const open = t('開く', 'Open');
    const answer = await vscode.window.showWarningMessage(
      t('ブラウザーで次のページを開きますか？', 'Open this page in the browser?'),
      { modal: true, detail: href },
      open,
    );
    if (answer === open) await vscode.env.openExternal(vscode.Uri.parse(href));
    return;
  }
  const link = resolveFileLink(href, folders);
  if (!link) {
    void vscode.window.showWarningMessage(
      plain(t(`ワークスペースにファイルが見つかりません: ${href}`, `No such file in the workspace: ${href}`)),
    );
    return;
  }
  const line = (link.line ?? 1) - 1;
  await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(link.file), {
    viewColumn: beside ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
    selection: link.line ? new vscode.Range(line, 0, Math.max(line, (link.endLine ?? 1) - 1), 0) : undefined,
  });
}

// ---- Registration with Claude Code ----

function currentConfig(context: vscode.ExtensionContext) {
  return serverConfig(installServer(context.asAbsolutePath('dist/server.js')));
}

function claudePath(): string {
  const claude = findClaude(vscode.extensions.getExtension('anthropic.claude-code')?.extensionPath);
  if (!claude) throw new Error(t('Claude Code が見つかりません。先に Claude Code をインストールしてください。', 'Claude Code was not found. Install it first.'));
  return claude;
}

async function checkConnection(context: vscode.ExtensionContext): Promise<void> {
  try {
    if (anyHooks()) {
      installHook(context.asAbsolutePath('dist/hook.js')); // match the updated contents and the VS Code location
      // Hooks of an earlier version (the args form) are not safe everywhere, so replace them without waiting for "Start"
      if (migrateHooks() === 'removed') {
        void vscode.window.showWarningMessage(plain(t(
          `Side Panel: Claude の状況の表示を止めました。${unsupportedPath(dataDir())}`,
          `Side Panel: the activity display was stopped. ${unsupportedPath(dataDir())}`,
        )));
      }
    }
    const config = currentConfig(context);
    const registration = await settledStatus(config);
    if (registration === 'outdated') {
      await register(claudePath(), config); // already connected, so only fix the paths that changed
    } else if (registration === 'none' && !context.globalState.get(ASK_KEY)) {
      const yes = t('接続', 'Connect');
      const never = t('今後表示しない', "Don't ask again");
      const answer = await vscode.window.showInformationMessage(
        t(`Side Panel を Claude Code に接続しますか？ユーザー設定に MCP サーバーを登録し、確認なしで使えるよう許可ルール「${PERMISSION_RULE}」を追加します。`, `Connect Side Panel to Claude Code? This registers an MCP server in your user settings and adds the permission rule "${PERMISSION_RULE}" so it can be used without prompts.`),
        yes,
        never,
      );
      if (answer === yes) await connect(context);
      else if (answer === never) await context.globalState.update(ASK_KEY, true);
    }
  } catch (e) {
    void vscode.window.showErrorMessage(plain(`Side Panel: ${(e as Error).message}`));
  }
}

async function connect(context: vscode.ExtensionContext): Promise<void> {
  try {
    const claude = claudePath();
    const added = setPermission(true); // if settings.json is broken, this stops here before registering
    try {
      await register(claude, currentConfig(context));
    } catch (e) {
      if (added) setPermission(false); // keep a rule that was already there
      throw e;
    }
    void vscode.window.showInformationMessage(
      t('Claude Code に接続しました。次に始める Claude Code のセッションから使われます。', 'Connected. Claude Code uses the pane from the next session you start.'),
    );
  } catch (e) {
    void vscode.window.showErrorMessage(plain(t(`Side Panel: 接続できませんでした。${(e as Error).message}`, `Side Panel: could not connect. ${(e as Error).message}`)));
  }
}

async function disconnect(): Promise<void> {
  // Even if one step fails, still undo the rest
  const errors: string[] = [];
  for (const step of [() => unregister(claudePath()), () => setPermission(false), () => setHooks(false)]) {
    try {
      await step();
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  if (errors.length) {
    const detail = errors.join(' / ');
    void vscode.window.showErrorMessage(plain(t(`Side Panel: 解除しきれませんでした。もう一度お試しください。${detail}`, `Side Panel: could not disconnect completely. Try again. ${detail}`)));
    return;
  }
  void vscode.window.showInformationMessage(t('Claude Code との接続を解除しました。', 'Disconnected from Claude Code.'));
}
