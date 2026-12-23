import * as vscode from 'vscode';
import type { SessionActivity } from './activity';
import type { Appearance } from './appearance';
import type { Session } from './bridge';
import type { HistoryView } from './history';
import { inChat, isSessionId } from './chats';
import type { Chat } from './follow';
import { pairSessions } from './groups';
import type { Action } from './messages';
import { type LoadPart, sendPart } from './parts';
import { movedPages, pageIds, pageKey, type PageRef, type PageState } from './store';
import { QUESTIONS_TAB, Unseen } from './unseen';

const FULL_VIEW_TYPE = 'claudeSidePanel.full';
/** A Side Panel taken out of the main one, showing one Claude chat only */
const CHAT_VIEW_TYPE = 'claudeSidePanel.chat';
const TITLE = 'Side Panel';
const WEBVIEW_OPTIONS = { enableScripts: true, localResourceRoots: [] };

/**
 * The tabs of one chat as a view left them: the tab in front and the docked one. The view keeps one per chat it has shown;
 * this side only carries it along when a chat moves to a view of its own and back. The view checks it again on arrival.
 */
interface TabView {
  active?: string;
  split?: unknown;
}

const MAX_TAB_VIEW = 2000;

function toTabView(value: unknown): TabView | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { active, split } = value as TabView;
  const view = { active: typeof active === 'string' ? active : undefined, split };
  return JSON.stringify(view).length <= MAX_TAB_VIEW ? view : undefined;
}

/** A chat dragged out of the pane into an editor tab of its own. Closing the tab gives the chat back to the pane */
interface Detached {
  panel: vscode.WebviewPanel;
  /** The Claude session id. Changes when the chat goes on as another session (/clear, /resume) */
  id: string;
  /** The chat's title when last known: the chat may no longer be open in a tab */
  title: string;
  /** The tab being shown */
  tab?: string;
  /** The tab docked beside it, also in view */
  also?: string;
  /** The chat's tabs, as the view last reported them. Handed back to the pane when the view is closed */
  view?: TabView;
}

/** Shows progress and all tabs in one editor tab. Whether something has been seen is shared with the page tabs. */
export class Pane implements vscode.WebviewPanelSerializer {
  /** Called when a tab is seen */
  onSeen: (tab: string) => void = () => {};
  /** Called when pages go on under new keys (old key -> new key), before the views get them */
  onPagesMoved: (moved: Map<string, string>) => void = () => {};

  private editor: vscode.WebviewPanel | undefined;
  /** Chats taken out of the pane, by Claude session id */
  private readonly detached = new Map<string, Detached>();
  /** The label of the Claude chat last in front. The window title is taken from the tab title, so it names the chat */
  private chatName: string | undefined;
  private sessions: Session[] = [];
  private registered = true;
  private hooks = false;
  private showSubagents = true;
  private activity: SessionActivity[] = [];
  /** The tab last viewed. Reopening starts on the same tab */
  private lastTab: string | undefined;
  /** The tab being shown */
  private tab: string | undefined;
  /** The tab docked beside it, also in view */
  private also: string | undefined;
  /** Views that showed a question without a page when they last reported: the next ones are seen there too */
  private readonly unseen = new Unseen();
  private appearance: Appearance | undefined;
  /** The Claude chat in front, when the pane follows it */
  private chat: Chat | undefined;
  /** The chat the view says it is filtering on. It can lag behind chat (held back while the user types) */
  private filter: string | undefined;
  /** A session the view must be able to show, until it answers with its tab */
  private pending: string | undefined;
  /** MCP session id -> Claude session id, as last sent: to notice a chat going on as another session */
  private claudeOf = new Map<string, string>();
  /** Page key -> page id, as last sent: to notice a page going on under another key */
  private pages = new Map<string, PageRef>();

  constructor(
    private readonly loadHtml: () => string,
    private readonly loadPart: LoadPart,
    private readonly onAction: (action: Action) => void,
    private readonly states: (keys: Iterable<string>) => Record<string, PageState>,
    /** What the History tab lists: everything, or one chat's for a view of its own. revision goes up when it changes */
    private readonly history: { revision(): number; list(chat?: string): { entries: HistoryView[]; chats: Record<string, string> } }
      = { revision: () => 0, list: () => ({ entries: [], chats: {} }) },
  ) {}

  /** The history each view has: it can be large, so it is sent only when it changed */
  private readonly sentHistory = new WeakMap<vscode.WebviewPanel, string>();

  private historyFor(surface: vscode.WebviewPanel) {
    const lock = this.lockOf(surface);
    const version = `${this.history.revision()}:${lock ?? ''}`;
    if (this.sentHistory.get(surface) === version) return undefined;
    // Sent while hidden it may not arrive, so it counts only once the view is visible
    if (surface.visible) this.sentHistory.set(surface, version);
    return this.history.list(lock);
  }

  /** What the settings screen shows. A view that does not have it open ignores this */
  postSettings(settings: object): void {
    for (const surface of this.surfaces()) void surface.webview.postMessage({ type: 'settings', ...settings });
  }

  /** Send the content again (the history changed without the sessions changing) */
  refresh(): void {
    this.postAll();
  }

  register(): vscode.Disposable {
    const serializers = [
      vscode.window.registerWebviewPanelSerializer(FULL_VIEW_TYPE, this),
      vscode.window.registerWebviewPanelSerializer(CHAT_VIEW_TYPE, {
        deserializeWebviewPanel: async (panel, state: { lock?: unknown } | undefined) => {
          const id = isSessionId(state?.lock) ? state.lock : undefined;
          if (!id || this.detached.has(id)) panel.dispose();
          else this.attachDetached(panel, id, panel.title.replace(/^● /, '')); // The mark is not part of the name
        },
      }),
    ];
    return { dispose: () => serializers.forEach((s) => s.dispose()) };
  }

  get isOpen(): boolean {
    return this.editor !== undefined;
  }

  /**
   * Open the pane in an editor tab and open the tab. If already open, bring it to the front.
   * With background, keep the focus where it is, and if already open, don't bring it to the front (used when opening automatically).
   */
  show(requestedTab?: string, column = vscode.ViewColumn.Active, background = false, reveal?: string): void {
    if (reveal !== undefined) {
      // A session of a chat that has a view of its own is shown there, not in the pane that leaves it out
      const owner = this.detached.get(this.sessions.find((s) => s.id === reveal)?.claudeSessionId ?? '');
      if (owner) {
        owner.panel.reveal();
        this.post(owner.panel, requestedTab); // Not the main pane's last tab: that may be a page of another chat
        return;
      }
      this.pending = reveal;
    }
    const startTab = requestedTab ?? this.lastTab;
    if (this.editor) {
      if (background) return;
      this.editor.reveal();
      this.post(this.editor, startTab);
      return;
    }
    this.attachEditor(
      vscode.window.createWebviewPanel(FULL_VIEW_TYPE, TITLE, { viewColumn: column, preserveFocus: background }, {
        ...WEBVIEW_OPTIONS,
        retainContextWhenHidden: true,
      }),
      startTab,
    );
  }

  /** Whether the tab is visible right now. With sessionId, also whether that session's content is on it */
  isWatching(tab: string, sessionId?: string): boolean {
    const session = this.sessions.find((s) => s.id === sessionId);
    // Questions without a page show under every tab but the settings. Decided from the tab in front, not from what the view last
    // reported: the view reports after it has drawn, which is after the notification was decided
    const on = (front?: string, also?: string) =>
      front === tab || also === tab || (tab === QUESTIONS_TAB && front !== undefined && front !== 'settings');
    if (this.editor?.visible && on(this.tab, this.also) && (!session || this.inMain(session))) return true;
    for (const d of this.detached.values()) if (d.panel.visible && on(d.tab, d.also) && (!session || inChat(session, d.id, true))) return true;
    return false;
  }

  /** Whether the main pane shows the session: not a chat that was taken out, and the chat chosen in the pane, if any */
  private inMain(session: Session): boolean {
    if (this.takenOut(session)) return false;
    // A filter naming a chat that was just taken out is not one: the view says so soon, and shows the others meanwhile
    const filter = this.filter && !this.detached.has(this.filter) ? this.filter : undefined;
    return !filter || inChat(session, filter);
  }

  /** Whether the session belongs to a chat that has a view of its own */
  private takenOut(session: Session): boolean {
    return session.claudeSessionId !== undefined && this.detached.has(session.claudeSessionId);
  }

  /** Whether the session's chat has a view of its own */
  hasOwnView(session: Session): boolean {
    return this.takenOut(session);
  }

  /** Bring the view of a chat taken out to the front without moving the focus (a question is waiting there) */
  revealOwn(session: Session): void {
    const d = session.claudeSessionId ? this.detached.get(session.claudeSessionId) : undefined;
    if (d && !d.panel.visible) d.panel.reveal(undefined, true);
  }

  /** The sessions a view is the place for: its chat, or for the pane all the others. Their updates mark the view */
  private ownedBy(surface: vscode.WebviewPanel): (sessionId: string) => boolean {
    const lock = this.lockOf(surface);
    return (id) => {
      const session = this.sessions.find((s) => s.id === id);
      return !session || (lock ? inChat(session, lock, true) : !this.takenOut(session));
    };
  }

  /** The sessions a view shows right now: for the pane, only the chat it is filtered on. Looking at a tab there sees only their updates */
  private shownBy(surface: vscode.WebviewPanel): (sessionId: string) => boolean {
    const lock = this.lockOf(surface);
    return (id) => {
      const session = this.sessions.find((s) => s.id === id);
      return !session || (lock ? inChat(session, lock, true) : this.inMain(session));
    };
  }

  setChatName(name: string | undefined): void {
    this.chatName = name;
    this.updateMarks();
  }

  /** The colors and the tab icon (the settings claudeSidePanel.theme and claudeSidePanel.tabIcon) */
  setAppearance(appearance: Appearance): void {
    this.appearance = appearance;
    for (const panel of [this.editor, ...[...this.detached.values()].map((d) => d.panel)]) if (panel) panel.iconPath = appearance.icon;
    for (const surface of this.surfaces()) void surface.webview.postMessage({ type: 'theme', theme: appearance.theme });
  }

  setChat(chat: Chat | undefined): void {
    this.chat = chat;
    this.updateMarks();
    for (const surface of this.surfaces()) void surface.webview.postMessage({ type: 'chat', chat: chat ?? null });
  }

  /** If the editor is hidden behind others, bring it to the front without moving the focus */
  revealEditor(): void {
    if (this.editor && !this.editor.visible) this.editor.reveal(undefined, true);
  }

  /** Open a Side Panel of its own for one chat, beside the pane (or in front, if it is already open). The pane then leaves the chat out */
  private detach(id: string, title: string, view?: TabView): void {
    const existing = this.detached.get(id);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Beside);
      return;
    }
    const panel = vscode.window.createWebviewPanel(CHAT_VIEW_TYPE, title, vscode.ViewColumn.Beside, { ...WEBVIEW_OPTIONS, retainContextWhenHidden: true });
    this.attachDetached(panel, id, title, view);
  }

  /** view: the chat's tabs as the pane left them, so its own view opens on the same ones */
  private attachDetached(panel: vscode.WebviewPanel, id: string, title: string, view?: TabView): void {
    const entry: Detached = { panel, id, title, view };
    this.detached.set(id, entry);
    if (this.appearance) panel.iconPath = this.appearance.icon;
    panel.onDidChangeViewState(() => this.post(panel));
    panel.onDidDispose(() => {
      if (this.detached.get(entry.id) === entry) this.detached.delete(entry.id);
      // The chat is back in the pane, on the tabs it was on in its own view
      if (this.editor && entry.view) void this.editor.webview.postMessage({ type: 'chatView', chat: entry.id, view: entry.view });
      this.postAll();
    });
    this.attach(panel, undefined, view);
    this.updateMarks();
    this.postAll(); // The pane leaves the chat out
  }

  /** After the window reloads, restore the editor that was open */
  async deserializeWebviewPanel(panel: vscode.WebviewPanel): Promise<void> {
    if (this.editor) panel.dispose();
    else this.attachEditor(panel);
  }

  update(sessions: Session[]): void {
    const chats = this.chatsMoved(sessions);
    const after = pageIds(sessions);
    const pages = movedPages(this.pages, after);
    this.pages = after;
    this.sessions = sessions;
    this.unseen.update(sessions);
    if (pages.size) this.onPagesMoved(pages); // First, so the content sent below has the input entered in them
    if (chats.size || pages.size) this.rekey(chats, pages);
    this.postAll();
  }

  /** Chats that went on as another Claude session (/clear or /resume in the same Claude Code): old id -> new id */
  private chatsMoved(sessions: Session[]): Map<string, string> {
    const moved = new Map<string, string>();
    for (const s of sessions) {
      const before = this.claudeOf.get(s.id);
      const now = s.claudeSessionId;
      // Not while another connected session still belongs to the old chat: that chat is still there.
      // An ended one does not count: hooks correct only connected sessions, so it keeps the old id
      if (before && now && before !== now && !sessions.some((x) => x.connected && x.claudeSessionId === before)) moved.set(before, now);
    }
    this.claudeOf = new Map(sessions.flatMap((s) => (s.claudeSessionId ? [[s.id, s.claudeSessionId] as const] : [])));
    return moved;
  }

  /** Carry what is kept under old ids over to the new ones, here and in every view (before they get the new content) */
  private rekey(chats: Map<string, string>, pages: Map<string, string>): void {
    for (const [before, now] of [...chats]) {
      const entry = this.detached.get(before);
      if (entry && this.detached.has(now)) { // The new chat has a view of its own already: the old view stays as it is
        chats.delete(before);
        continue;
      }
      if (entry) {
        this.detached.delete(before);
        entry.id = now; // The view of the chat stays the view of the chat
        this.detached.set(now, entry);
      }
      if (this.filter === before) this.filter = now;
    }
    if (!chats.size && !pages.size) return;
    const rename = (tab: string | undefined) => (tab !== undefined && pages.get(tab)) || tab;
    this.tab = rename(this.tab);
    this.also = rename(this.also);
    this.lastTab = rename(this.lastTab);
    for (const d of this.detached.values()) {
      d.tab = rename(d.tab);
      d.also = rename(d.also);
      if (d.view) {
        const split = d.view.split as { key?: unknown } | undefined;
        const key = typeof split?.key === 'string' ? split.key : undefined;
        d.view = { active: rename(d.view.active), split: key ? { ...split, key: rename(key) } : d.view.split };
      }
    }
    const message = { type: 'rekey', chats: Object.fromEntries(chats), pages: Object.fromEntries(pages) };
    for (const surface of this.surfaces()) void surface.webview.postMessage(message);
  }

  setRegistered(registered: boolean): void {
    this.registered = registered;
    this.postAll();
  }

  /** Changes with every tool call, so the whole content is not resent */
  setActivity(activity: SessionActivity[]): void {
    this.activity = activity;
    const links = pairSessions(this.sessions, activity);
    for (const surface of this.surfaces()) void surface.webview.postMessage({ type: 'activity', activity, links, showSubagents: this.showSubagents });
  }

  /** Whether the pane shows subagents (the setting claudeSidePanel.showSubagents). Send before the activity */
  setShowSubagents(show: boolean): void {
    this.showSubagents = show;
  }

  /** Whether the Claude Code hooks are set. Without them no activity arrives, and the pane offers to start */
  setHooks(enabled: boolean): void {
    this.hooks = enabled;
    this.postAll();
  }

  private attachEditor(panel: vscode.WebviewPanel, startTab?: string): void {
    this.editor = panel;
    this.filter = undefined;
    if (this.appearance) panel.iconPath = this.appearance.icon;
    panel.onDidChangeViewState(() => this.post(panel));
    panel.onDidDispose(() => {
      this.editor = undefined;
      this.tab = undefined;
      this.also = undefined;
      this.updateMarks();
    });
    this.attach(panel, startTab);
    // A restored tab keeps the title it was saved with until this
    this.updateMarks();
  }

  /** startView: the tabs a view of a chat's own starts on (see TabView) */
  private attach(surface: vscode.WebviewPanel, startTab?: string, startView?: TabView): void {
    surface.webview.options = WEBVIEW_OPTIONS;
    surface.webview.onDidReceiveMessage((message) => {
      if (sendPart(surface.webview, this.loadPart, message)) return;
      const lock = this.lockOf(surface);
      if (message.type === 'ready') {
        if (!lock) this.filter = undefined; // A new view says so again if it filters
        this.sentHistory.delete(surface);
        this.post(surface, startTab, startView);
        // moving to another window recreates it and sends ready again; then keep the tab being viewed
        startTab = undefined;
        startView = undefined;
      } else if (message.type === 'active') this.onActive(surface, message.tab, typeof message.also === 'string' ? message.also : undefined, message.view);
      else if (message.type === 'detachChat') {
        if (!lock && isSessionId(message.chatId)) this.detach(message.chatId, typeof message.title === 'string' && message.title ? message.title : TITLE, toTabView(message.view));
      } else if (message.type === 'scope') {
        if (lock) return;
        this.filter = typeof message.filter === 'string' ? message.filter : undefined;
        this.updateMarks(); // The title names the chat shown, which may be one picked in the pane
      }
      else this.onAction(message);
    });
    surface.webview.html = this.loadHtml();
  }

  private onActive(surface: vscode.WebviewPanel, tab: string, also?: string, view?: unknown): void {
    const lock = this.lockOf(surface);
    if (!lock) this.pending = undefined; // The view got the content, so it must not be revealed again later
    const entry = lock ? this.detached.get(lock) : undefined;
    if (entry) {
      entry.tab = tab;
      entry.also = also;
      entry.view = toTabView(view) ?? entry.view;
    } else {
      this.tab = tab;
      this.also = also;
    }
    if (!surface.visible) return;
    if (!entry) this.lastTab = tab; // The pane reopens on its own tab, not on one of a chat taken out
    const inSight = [tab, also, tab === 'settings' ? undefined : QUESTIONS_TAB].filter((t): t is string => Boolean(t));
    for (const seen of new Set(inSight)) {
      this.onSeen(seen);
      this.markSeen(seen, surface);
    }
  }

  /** from is the place that already knows the tab was seen */
  markSeen(tab: string, from?: vscode.WebviewPanel): void {
    if (!this.unseen.seen(tab, from && this.shownBy(from))) return;
    for (const other of this.surfaces()) {
      if (other !== from) void other.webview.postMessage({ type: 'unseen', ...this.unseenFor(other) });
    }
    this.updateMarks();
  }

  /** The unseen tabs of a view, with the sessions whose update each holds (the view marks a shared tab only for the chats it shows) */
  private unseenFor(surface: vscode.WebviewPanel): { unseen: string[]; owners: Record<string, string[]> } {
    const owned = this.ownedBy(surface);
    return { unseen: this.unseen.list(owned), owners: this.unseen.owners(owned) };
  }

  private surfaces(): vscode.WebviewPanel[] {
    return [...(this.editor ? [this.editor] : []), ...[...this.detached.values()].map((d) => d.panel)];
  }

  /** The chat a view was taken out for. undefined: the main pane */
  private lockOf(surface: vscode.WebviewPanel): string | undefined {
    for (const d of this.detached.values()) if (d.panel === surface) return d.id;
    return undefined;
  }

  private postAll(): void {
    this.surfaces().forEach((s) => this.post(s));
  }

  /** Content sent while hidden may not arrive, so resend it when it becomes visible too */
  private post(surface: vscode.WebviewPanel, startTab?: string, startView?: TabView): void {
    void surface.webview.postMessage({
      type: 'sessions',
      sessions: this.sessions,
      registered: this.registered,
      hooks: this.hooks,
      showSubagents: this.showSubagents,
      activity: this.activity,
      links: pairSessions(this.sessions, this.activity),
      ...this.unseenFor(surface),
      states: this.states(this.sessions.flatMap((s) => s.panes.map((p) => pageKey(s.id, p.id)))),
      startTab,
      startView,
      chat: this.chat ?? null,
      lock: this.lockOf(surface),
      detached: [...this.detached.keys()],
      history: this.historyFor(surface),
      theme: this.appearance?.theme ?? 'auto',
      reveal: this.pending,
    });
    this.updateMarks();
  }

  /** While the tab is visible, the dots on the tabs show updates, so the mark on the editor title is added only when it is hidden */
  private updateMarks(): void {
    if (this.editor) {
      const count = this.editor.visible ? 0 : this.unseen.list(this.ownedBy(this.editor)).length;
      // A filter naming a chat just taken out is not one (as in inMain): the view says so soon
      const filter = this.filter && !this.detached.has(this.filter) ? this.filter : undefined;
      const picked = filter ? this.chat?.chats?.find((c) => c.id === filter)?.title : undefined;
      // The chat in front may have a tab of its own: the pane is then not named after it, but after the one chat left in it, if so
      const front = this.chat?.id !== undefined && this.detached.has(this.chat.id);
      const left = this.chat?.chats?.filter((c) => c.id === undefined || !this.detached.has(c.id)) ?? [];
      const lone = front && left.length === 1 ? left[0].title : undefined;
      this.setTitle(this.editor, picked ?? (front ? lone : this.chatName) ?? TITLE, count); // The icon on the tab marks it as the Side Panel
    }
    for (const d of this.detached.values()) {
      d.title = this.chat?.chats?.find((c) => c.id === d.id)?.title ?? d.title;
      const count = d.panel.visible ? 0 : this.unseen.list(this.ownedBy(d.panel)).length;
      this.setTitle(d.panel, d.title, count);
    }
  }

  private setTitle(panel: vscode.WebviewPanel, base: string, count: number): void {
    const title = count ? `● ${base}` : base;
    if (panel.title !== title) panel.title = title;
  }
}
