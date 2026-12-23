import * as vscode from 'vscode';
import { clean, matchChat, NO_TITLE, type Titles } from './chats';

/** The chat the pane follows. id is undefined when the tab cannot be matched to a session (the pane then shows all) */
export interface Chat {
  id?: string;
  title: string;
  /** Every Claude chat open in an editor tab, in tab order (the one in front included), so the pane can offer each */
  chats?: { id?: string; title: string; front?: true }[];
}

/** The title may reach the transcript a moment after the tab label changes */
const RETRY_MS = 2000;
/** Sessions and activity change often: look at most this often for them */
const DEBOUNCE_MS = 200;

const isChat = (tab: vscode.Tab | undefined): tab is vscode.Tab =>
  tab !== undefined && tab.input instanceof vscode.TabInputWebview && tab.input.viewType.includes('claudeVSCodePanel');

/** Watches the editor tabs and tells which Claude Code chat is in front */
export class ChatFollower implements vscode.Disposable {
  /** The Claude chat tab last in front. Kept while the user looks at other tabs, such as a file or the Side Panel */
  private tab: vscode.Tab | undefined;
  /** Chat tabs that were in front, the latest first: where to go back to when one is closed */
  private recent: vscode.Tab[] = [];
  private sent: string | undefined;
  private retry: NodeJS.Timeout | undefined;
  private retried: string | undefined;
  private soon: NodeJS.Timeout | undefined;
  private readonly listeners: vscode.Disposable[];

  constructor(
    private readonly titles: Titles,
    /** The ids of the sessions the extension knows about */
    private readonly known: () => Iterable<string>,
    private readonly onChange: (chat: Chat | undefined) => void,
    /** The label of the chat last in front, also when following is off */
    private readonly onName: (name: string | undefined) => void,
    /** The name before a reload, kept while no chat has been chosen and a chat with that name is open */
    private name?: string,
  ) {
    const check = () => this.check();
    this.listeners = [vscode.window.tabGroups.onDidChangeTabs(check), vscode.window.tabGroups.onDidChangeTabGroups(check)];
  }

  dispose(): void {
    clearTimeout(this.retry);
    clearTimeout(this.soon);
    this.listeners.forEach((l) => l.dispose());
  }

  /** Sessions, activity or titles may have changed: look again shortly. Not postponed by further calls */
  refresh(): void {
    this.soon ??= setTimeout(() => this.check(), DEBOUNCE_MS);
  }

  /** Look again now: the tabs or the setting changed */
  check(): void {
    clearTimeout(this.soon);
    this.soon = undefined;
    const chat = this.find();
    const name = this.chatName();
    if (name !== this.name) {
      this.name = name;
      this.onName(name);
    }
    const json = JSON.stringify(chat);
    if (json === this.sent) return;
    this.sent = json;
    this.onChange(chat);
  }

  /** The name for the pane title */
  private chatName(): string | undefined {
    if (!this.tab) {
      const open = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(isChat);
      return open.some((t) => clean(t.label) === this.name) ? this.name : undefined;
    }
    const label = clean(this.tab.label);
    return label && label !== NO_TITLE ? label : undefined;
  }

  /** Chooses the chat tab. undefined: following is off, or there is no chat in an editor tab */
  private find(): Chat | undefined {
    const known = new Set(this.known());
    this.titles.keep(known);
    const { all, activeTabGroup } = vscode.window.tabGroups;
    const chats = all.flatMap((g) => g.tabs).filter(isChat);
    const front = activeTabGroup?.activeTab;
    this.recent = this.recent.filter((t) => chats.includes(t));
    if (isChat(front)) this.recent = [front, ...this.recent.filter((t) => t !== front)];
    this.tab = this.recent[0];
    if (!this.tab) {
      // None has been in front: take the chat on screen if there is only one
      const visible = all.map((g) => g.activeTab).filter(isChat);
      this.tab = visible.length === 1 ? visible[0] : undefined;
      if (this.tab) this.recent = [this.tab];
    }
    if (!this.tab || !vscode.workspace.getConfiguration('claudeSidePanel').get('followActiveChat', true)) return undefined;
    const titles = new Map<string, string>();
    for (const id of known) {
      const title = this.titles.title(id);
      if (title) titles.set(id, title);
    }
    const label = this.tab.label;
    const labels = chats.map((c) => c.label);
    const id = matchChat(label, labels, titles);
    const list = chats.map((c) => ({ id: matchChat(c.label, labels, titles), title: clean(c.label), front: c === this.tab || undefined }));
    // One retry per label, not repeated: later changes of sessions and activity look again anyway
    if (!id && this.retried !== label) {
      this.retried = label;
      clearTimeout(this.retry);
      this.retry = setTimeout(() => this.check(), RETRY_MS);
    }
    return { id, title: label.trim(), chats: list };
  }
}
