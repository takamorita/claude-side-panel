import * as vscode from 'vscode';
import type { SessionActivity } from './activity';
import type { Session } from './bridge';
import { t } from './i18n';
import type { HtmlEditors } from './editors';
import type { Pane } from './pane';
import { plain } from './plain';
import { pageKey } from './store';
import { MAIN_TASK } from './protocol';
import { PROGRESS_TAB, QUESTIONS_TAB } from './unseen';

/** Reports finished work and questions in the status bar and notifications. Also shows a progress summary in the status bar. */
export class Notifier implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('claudeSidePanel.status', vscode.StatusBarAlignment.Left, 0);
  private sessions: Session[] = [];
  private readonly focus = vscode.window.onDidChangeWindowState(() => {
    if (this.isWatching(PROGRESS_TAB)) this.seen(PROGRESS_TAB);
  });
  private readonly running = new Set<string>();
  private readonly asked = new Set<string>();
  /** Tasks that ended while another task of the same session (e.g. a subagent's bar) is still running. Reported when the last one ends */
  private readonly held = new Map<string, { session: string; title: string; failed: boolean; note: string }>();
  /** Progress that has finished but not been seen yet */
  private readonly finished = new Map<string, { title: string; failed: boolean }>();
  /** Claude's current activity. Shown to the right of the progress */
  private readonly activityItem = vscode.window.createStatusBarItem('claudeSidePanel.activity', vscode.StatusBarAlignment.Left, -1);
  private activity: SessionActivity[] = [];
  /** Timer that advances the elapsed time. Runs only while something is active */
  private ticker: NodeJS.Timeout | undefined;
  /** Looks again at a result held back by subagent bars that may be forgotten */
  private recheck: NodeJS.Timeout | undefined;

  constructor(
    private readonly pane: Pane,
    private readonly editors: HtmlEditors,
    private readonly show: (tab: string, sessionId: string) => void,
  ) {
    this.item.name = 'Side Panel';
    this.activityItem.name = t('Claude の状況', 'Claude activity');
    this.activityItem.command = { command: 'claudeSidePanel.show', title: 'Side Panel', arguments: [PROGRESS_TAB] };
  }

  dispose(): void {
    clearInterval(this.ticker);
    clearTimeout(this.recheck);
    this.activityItem.dispose();
    this.item.dispose();
    this.focus.dispose();
  }

  /** A tab was seen */
  seen(tab: string): void {
    if (tab !== PROGRESS_TAB || !this.finished.size || !vscode.window.state.focused) return;
    // Results of chats no view of Progress shows have not been seen
    const visible = [...this.finished.keys()].filter((key) => this.pane.isWatching(PROGRESS_TAB, key.slice(0, key.indexOf('/'))));
    if (!visible.length) return;
    visible.forEach((key) => this.finished.delete(key));
    this.render();
  }

  update(sessions: Session[]): void {
    this.sessions = sessions;
    const tasks = new Set(sessions.flatMap((s) => s.tasks.map((x) => `${s.id}/${x.id}`)));
    for (const key of this.finished.keys()) if (!tasks.has(key)) this.finished.delete(key); // it was closed
    for (const key of this.running) if (!tasks.has(key)) this.running.delete(key);
    const questions = new Set(sessions.flatMap((s) => s.questions.map((q) => q.id)));
    for (const id of this.asked) if (!questions.has(id)) this.asked.delete(id);
    for (const key of this.held.keys()) if (!tasks.has(key)) this.held.delete(key);
    for (const session of sessions) {
      if (!session.connected) continue;
      for (const task of session.tasks) this.checkTask(session.id, task);
      this.settle(session);
      for (const question of session.questions) {
        if (this.asked.has(question.id)) continue;
        this.asked.add(question.id);
        const tab = questionTab(session, question.paneId);
        if (!this.isWatching(tab, session.id)) {
          this.notify(t(`Claude からの質問: ${question.text}`, `Claude asks: ${question.text}`), t('答える', 'Answer'), tab, session.id);
        }
      }
    }
    this.render();
  }

  setActivity(activity: SessionActivity[]): void {
    this.activity = activity;
    this.renderActivity();
  }

  private renderActivity(now = Date.now()): void {
    // Don't show sessions that have done nothing but wait for input for a long time
    const shown = this.activity.filter((a) => a.state !== 'idle' || a.agents > 0 || now - a.updatedAt < IDLE_HIDE_MS);
    // The list keeps a fixed order; the headline is the first session that is not just waiting, else the first
    const current = shown.find((a) => a.state !== 'idle') ?? shown[0];
    const moving = shown.some((a) => a.state !== 'idle');
    if (moving && !this.ticker) this.ticker = setInterval(() => this.renderActivity(), 1000);
    if (!moving && this.ticker) {
      clearInterval(this.ticker);
      this.ticker = undefined;
    }
    if (!current) {
      this.activityItem.hide();
      return;
    }
    const agents = current.agents ? ` $(organization) ${current.agents}` : '';
    const context = current.usage ? ` · ${tokens(current.usage.context)} ${t('トークン', 'tokens')}` : '';
    this.activityItem.text = `${stateText(current, now)}${agents}${context}`;
    this.activityItem.tooltip = shown.map((a) => activityDetail(a, now)).join('\n\n');
    this.activityItem.backgroundColor = current.state === 'permission' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.activityItem.show();
  }

  private checkTask(session: string, task: Session['tasks'][number]): void {
    const key = `${session}/${task.id}`;
    if (task.state === 'running') {
      this.running.add(key);
      this.finished.delete(key);
      this.held.delete(key);
      return;
    }
    if (this.running.delete(key)) this.held.set(key, { session, title: task.title, failed: task.state === 'failed', note: task.note });
  }

  /** Reports ended tasks once nothing else in the session is running, so parallel subagent bars give one notification */
  private settle(session: Session): void {
    const ended = [...this.held].filter(([, h]) => h.session === session.id);
    if (!ended.length) return;
    const now = Date.now();
    // A subagent bar that nobody updated for a while was forgotten or lost: it must not hold back the result forever
    const waiting = session.tasks.filter((x) => x.state === 'running' && !(SUB_TASK.test(x.id) && now - x.updatedAt > FORGOTTEN_BAR_MS));
    if (waiting.length) {
      if (waiting.every((x) => SUB_TASK.test(x.id)) && !this.recheck) {
        this.recheck = setTimeout(() => {
          this.recheck = undefined;
          this.update(this.sessions);
        }, RECHECK_MS);
      }
      return;
    }
    for (const [key] of ended) this.held.delete(key);
    if (this.isWatching(PROGRESS_TAB, session.id)) return;
    const failed = ended.some(([, x]) => x.failed);
    // Name the failed one if any, else the main bar, else the last one
    const [key, h] = ended.find(([, x]) => x.failed) ?? ended.find(([k]) => k === `${session.id}/${MAIN_TASK}`) ?? ended[ended.length - 1];
    this.finished.set(key, { title: h.title, failed });
    const result = failed ? t('失敗', 'Failed') : t('完了', 'Done');
    const message = `${result}: ${h.title}${h.note ? t(`（${h.note}）`, ` (${h.note})`) : ''}`;
    this.notify(message, t('進捗を見る', 'Show progress'), PROGRESS_TAB, session.id);
  }

  private isWatching(tab: string, sessionId?: string): boolean {
    return vscode.window.state.focused && (this.pane.isWatching(tab, sessionId) || this.editors.isWatching(tab));
  }

  private notify(message: string, action: string, tab: string, sessionId: string): void {
    if (!vscode.workspace.getConfiguration('claudeSidePanel').get('notify', true)) return;
    void vscode.window.showInformationMessage(plain(message), action).then((answer) => {
      if (answer === action) this.show(tab, sessionId);
    });
  }

  private render(): void {
    const asking = this.sessions.find((s) => s.questions.length > 0);
    const tasks = this.sessions.filter((s) => s.connected).flatMap((s) => s.tasks);
    const task = tasks.find((x) => x.state === 'running');
    let tab = PROGRESS_TAB;
    let reveal: string | undefined;
    this.item.backgroundColor = undefined;
    if (asking) {
      const [question] = asking.questions;
      tab = questionTab(asking, question.paneId);
      reveal = asking.id;
      this.item.text = `$(question) ${t('Claude からの質問', 'Question from Claude')}`;
      this.item.tooltip = question.text;
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else if (task) {
      const percent = Math.floor((task.done / task.total) * 100);
      this.item.text = `$(sync~spin) ${percent}% ${task.done}/${task.total}${t('件', '')}`;
      this.item.tooltip = task.note ? `${task.title}\n${task.note}` : task.title;
    } else if (this.finished.size) {
      const results = [...this.finished.values()];
      const failed = results.filter((r) => r.failed);
      const shown = failed.length ? failed : results;
      const count = shown.length > 1 ? ` ${shown.length}${t('件', '')}` : '';
      this.item.text = (failed.length ? `$(error) ${t('失敗', 'Failed')}` : `$(check) ${t('完了', 'Done')}`) + count;
      this.item.tooltip = results.map((r) => `${r.failed ? t('失敗', 'Failed') : t('完了', 'Done')}: ${r.title}`).join('\n');
    } else {
      // Even when there is nothing, keep it shown as a way to open the pane
      this.item.text = '$(window)';
      this.item.tooltip = t('Side Panel をエディターで開く', 'Open Side Panel in the editor');
    }
    this.item.command = { command: 'claudeSidePanel.show', title: 'Side Panel', arguments: reveal === undefined ? [tab] : [tab, reveal] };
    this.item.show();
  }
}

/** The tab where a question appears. The shared 'questions' key if there is no page to answer while looking at (the pane shows those under every tab). */
export function questionTab(session: Session, paneId: string | undefined): string {
  return session.panes.some((p) => p.id === paneId) ? pageKey(session.id, paneId!) : QUESTIONS_TAB;
}

/** The id that the parent gives a subagent's progress bar (see the instructions to Claude) */
const SUB_TASK = /^sub-/i;
/** A subagent bar not updated for this long no longer holds back the finished result, and how often to look again */
const FORGOTTEN_BAR_MS = 5 * 60 * 1000;
const RECHECK_MS = 30 * 1000;

/** Running subagents listed in the status bar tooltip */
const MAX_TOOLTIP_AGENTS = 3;

/** Time from when a session is only waiting for input until it is removed from the status bar */
const IDLE_HIDE_MS = 30 * 60 * 1000;

export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** Shorten a number, e.g. 12,345 to 12k */
export function tokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M`;
  if (count >= 1000) return `${Math.round(count / 1000)}k`;
  return String(count);
}

/** A status bar item turns "$(name)" into an icon, so text chosen by Claude (a shell command with $(...)) must not contain it */
const iconSafe = (text: string) => text.replace(/\$\(/g, '$\u200b(');

function stateText(a: SessionActivity, now: number): string {
  const time = ` ${elapsed(now - a.since)}`;
  switch (a.state) {
    case 'tool': {
      const tool = a.tool;
      if (!tool) return `$(loading~spin) ${t('考え中', 'Thinking')}${time}`; // The tool list was emptied by a late event
      const more = tool.count > 1 ? ` +${tool.count - 1}` : '';
      return `$(gear~spin) ${tool.name}${tool.text ? `: ${iconSafe(tool.text.slice(0, 40))}` : ''}${more} ${elapsed(now - tool.since)}`;
    }
    case 'permission':
      return `$(bell) ${t('許可待ち', 'Waiting for permission')}${time}`;
    case 'compacting':
      return `$(fold) ${t('会話を圧縮中', 'Compacting')}${time}`;
    case 'thinking':
      return `$(loading~spin) ${t('考え中', 'Thinking')}${time}`;
    default:
      return a.failed ? `$(error) ${t('止まりました', 'Stopped')}` : `$(check) ${t('入力待ち', 'Waiting for you')}`;
  }
}

/** Details for one session, shown in the status bar tooltip */
function activityDetail(a: SessionActivity, now: number): string {
  const folder = a.folder || 'Claude Code';
  const time = new Date(a.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const lines = [t(`${folder}（${time} から）`, `${folder} (started ${time})`)];
  lines.push(stateText(a, now).replace(/\$\([^)]*\) ?/, ''));
  if (a.asking) lines.push(a.asking);
  if (a.agents) lines.push(t(`サブエージェント ${a.agents} 個が動作中`, `${a.agents} ${a.agents === 1 ? 'subagent' : 'subagents'} running`));
  const running = a.subagents.filter((r) => r.endedAt === undefined);
  for (const row of running.slice(0, MAX_TOOLTIP_AGENTS)) lines.push(`  ${row.type || t('サブエージェント', 'subagent')}${row.description ? `: ${row.description.slice(0, 80)}` : ''}`);
  const extra = Math.max(a.agents, running.length) - MAX_TOOLTIP_AGENTS;
  if (extra > 0) lines.push(t(`  ほか ${extra} 個`, `  +${extra} more`));
  if (a.usage) {
    lines.push(t(`会話の長さ ${a.usage.context.toLocaleString()} トークン（最後の応答の時点）`, `Conversation length ${a.usage.context.toLocaleString()} tokens (at the last response)`));
    if (a.usage.input !== undefined && a.usage.output !== undefined) {
      lines.push(t(`このチャットの合計: 入力 ${a.usage.input.toLocaleString()}・出力 ${a.usage.output.toLocaleString()} トークン（入力はキャッシュから読み直した分を含む）`,
        `This chat in total: ${a.usage.input.toLocaleString()} in, ${a.usage.output.toLocaleString()} out tokens (input includes cache reads)`));
    }
  }
  return lines.join('\n');
}
