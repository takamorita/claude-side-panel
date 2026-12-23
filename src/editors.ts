import * as vscode from 'vscode';
import type { Session } from './bridge';
import type { Appearance } from './appearance';
import type { Action } from './messages';
import { type LoadPart, sendPart } from './parts';
import type { HtmlPane, Question } from './protocol';
import { movedPages, pageIds, pageKey, type PageRef, type PageState } from './store';

const VIEW_TYPE = 'claudeSidePanel.html';
const WEBVIEW_OPTIONS = { enableScripts: true, localResourceRoots: [] };

interface Entry {
  key: string;
  panel: vscode.WebviewPanel;
  pane: HtmlPane;
  /** Questions answered while looking at this page */
  questions: Question[];
  /** Updated while hidden */
  updated?: boolean;
}

/** HTML tabs opened in the editor area. They stay until the user closes them, even if closed in the pane. */
export class HtmlEditors implements vscode.WebviewPanelSerializer {
  private readonly open = new Map<string, Entry>();
  /** Keys of the pages shown in the pane */
  private shown = new Map<string, PageRef>();
  private asked = new Map<string, Question[]>();
  /** Old key to new key, for pages a new session showed again with the same id */
  private readonly moved = new Map<string, string>();
  private appearance: Appearance | undefined;
  /** Called when an update is seen in an editor */
  onSeen: (key: string) => void = () => {};

  constructor(
    private readonly loadHtml: () => string,
    private readonly loadPart: LoadPart,
    private readonly readPage: (key: string) => HtmlPane | undefined,
    private readonly onAction: (action: Action) => void,
    private readonly states: (keys: Iterable<string>) => Record<string, PageState>,
  ) {}

  register(): vscode.Disposable {
    return vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, this);
  }

  /** The colors and the tab icon, for every open editor */
  setAppearance(appearance: Appearance): void {
    this.appearance = appearance;
    for (const { panel } of this.open.values()) {
      panel.iconPath = appearance.icon;
      void panel.webview.postMessage({ type: 'theme', theme: appearance.theme });
    }
  }

  /** beside: open it in the group beside the active one (a tab dragged out of the pane) */
  show(key: string, pane: HtmlPane, beside = false): void {
    const existing = this.open.get(key);
    if (existing) {
      if (existing.pane.html !== pane.html) { // a file picked again
        existing.pane = pane;
        this.post(existing);
      }
      existing.panel.reveal(beside ? vscode.ViewColumn.Beside : undefined);
      this.onSeen(key);
      return;
    }
    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, pane.title, beside ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active, {
      ...WEBVIEW_OPTIONS,
      retainContextWhenHidden: true,
    });
    this.attach({ key, panel, pane, questions: this.asked.get(key) ?? [] });
    this.onSeen(key);
  }

  /** Whether the page is visible right now in its own editor */
  isWatching(key: string): boolean {
    return this.open.get(key)?.panel.visible === true;
  }

  /** Make the front editor open the page's "…" menu */
  requestMenu(): void {
    const entry = [...this.open.values()].find((e) => e.panel.active);
    if (entry) void entry.panel.webview.postMessage({ type: 'requestMenu' });
  }

  /** After the window reloads, restore the editors that were open */
  async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: { editorKey?: string } | undefined): Promise<void> {
    // A hidden editor is restored only when it becomes visible. If the page was replaced meanwhile, show the new one
    const key = state?.editorKey && this.currentKey(state.editorKey);
    const pane = key ? this.readPage(key) : undefined;
    if (!key || !pane || this.open.has(key)) {
      panel.dispose(); // a page gone from history, or one already reopened before restoring
      return;
    }
    panel.webview.options = WEBVIEW_OPTIONS;
    this.attach({ key, panel, pane, questions: this.asked.get(key) ?? [] });
  }

  /** When Claude replaces a page, update the open editors too */
  update(sessions: Session[]): void {
    const pages = sessions.flatMap((session) =>
      session.panes.map((pane) => ({
        key: pageKey(session.id, pane.id),
        pane,
        questions: session.questions.filter((q) => q.paneId === pane.id),
      })),
    );
    this.asked = new Map(pages.map(({ key, questions }) => [key, questions]));
    this.followMoved(pageIds(sessions));
    for (const entry of this.open.values()) {
      if (entry.questions.length && !this.asked.has(entry.key)) { // closed in the pane; the questions moved to the pane, where they show under every tab
        entry.questions = [];
        this.post(entry);
      }
    }
    for (const { key, pane, questions } of pages) {
      const entry = this.open.get(key);
      if (!entry) continue;
      const ids = (list: Question[]) => list.map((q) => q.id).join();
      const asksMore = questions.some((q) => !entry.questions.some((e) => e.id === q.id));
      const samePage = entry.pane.html === pane.html && entry.pane.title === pane.title;
      if (samePage && ids(questions) === ids(entry.questions)) continue;
      entry.pane = pane;
      entry.questions = questions;
      if (samePage && !asksMore) { // only finished answering
        this.post(entry);
        continue;
      }
      entry.updated = !entry.panel.visible;
      this.updateTitle(entry);
      this.post(entry);
      if (entry.panel.visible) this.onSeen(key);
    }
  }

  /**
   * When the session changes, so does the key (see movedPages; the pane follows the same rule).
   * Pages opened from history are not in the pane, so they are not replaced here.
   */
  private followMoved(next: Map<string, PageRef>): void {
    for (const [oldKey, newKey] of movedPages(this.shown, next)) {
      this.moved.set(oldKey, newKey);
      const entry = this.open.get(oldKey);
      if (!entry || this.open.has(newKey)) continue;
      this.open.delete(oldKey);
      entry.key = newKey;
      this.open.set(newKey, entry);
      this.post(entry); // make it remember the new key in case of a reload
    }
    this.shown = next;
  }

  private currentKey(key: string): string {
    const seen = new Set([key]); // A page that moved A to B and later B to A would otherwise go round forever
    for (let next = this.moved.get(key); next && !seen.has(next); next = this.moved.get(key)) {
      seen.add(next);
      key = next;
    }
    return key;
  }

  /** Add the same mark as the whole-pane editor */
  private updateTitle({ panel, pane, updated }: Entry): void {
    const title = updated ? `● ${pane.title}` : pane.title;
    if (panel.title !== title) panel.title = title;
  }

  private attach(entry: Entry): void {
    this.open.set(entry.key, entry);
    if (this.appearance) entry.panel.iconPath = this.appearance.icon;
    this.updateTitle(entry);
    entry.panel.onDidChangeViewState(() => {
      if (!entry.panel.visible || !entry.updated) return;
      entry.updated = false;
      this.updateTitle(entry);
      this.onSeen(entry.key);
    });
    entry.panel.onDidDispose(() => {
      if (this.open.get(entry.key) === entry) this.open.delete(entry.key);
    });
    entry.panel.webview.onDidReceiveMessage((message) => {
      if (sendPart(entry.panel.webview, this.loadPart, message)) return;
      if (message.type === 'ready') this.post(entry);
      else if (message.type !== 'active') this.onAction(message);
    });
    entry.panel.webview.html = this.loadHtml();
  }

  private post({ key, panel, pane, questions }: Entry): void {
    const id = key.slice(0, key.indexOf('/'));
    const session: Session = { id, connected: true, tasks: [], panes: [pane], questions, notes: [] };
    void panel.webview.postMessage({ type: 'sessions', sessions: [session], editorKey: key, states: this.states([key]), theme: this.appearance?.theme ?? 'auto' });
  }
}
