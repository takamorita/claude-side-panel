import type { Session } from './bridge';
import { pageKey } from './store';

/** The key for the "Progress" tab in the pane. HTML tabs use pageKey(). */
export const PROGRESS_TAB = 'progress';
/** The tab for questions not tied to a page */
export const QUESTIONS_TAB = 'questions';

/** Remembers tabs that Claude updated and the user has not looked at yet */
export class Unseen {
  /** The tab -> the sessions whose update it holds (Progress and Questions are shared by all sessions, so one view seeing them is not every view seeing them) */
  private readonly tabs = new Map<string, Set<string>>();

  private contents = new Map<string, string>();

  /** The unseen tabs. With visible, only those holding an update of a session the view shows */
  list(visible?: (sessionId: string) => boolean): string[] {
    return [...this.tabs].filter(([, owners]) => !visible || [...owners].some(visible)).map(([tab]) => tab);
  }

  /** The sessions whose update each unseen tab holds. With visible, only those sessions. A view uses it to mark Progress and Questions only for the chats it shows */
  owners(visible?: (sessionId: string) => boolean): Record<string, string[]> {
    const result: Record<string, string[]> = {};
    for (const [tab, owners] of this.tabs) {
      const ids = [...owners].filter((id) => !visible || visible(id));
      if (ids.length) result[tab] = ids;
    }
    return result;
  }

  /** True if the tab was unseen. With visible, only the updates of sessions the view shows were seen */
  seen(tab: string, visible?: (sessionId: string) => boolean): boolean {
    const owners = this.tabs.get(tab);
    if (!owners) return false;
    const seen = [...owners].filter((id) => !visible || visible(id));
    if (!seen.length) return false;
    seen.forEach((id) => owners.delete(id));
    if (!owners.size) this.tabs.delete(tab);
    return true;
  }

  private add(tab: string, sessionId: string): void {
    const owners = this.tabs.get(tab);
    if (owners) owners.add(sessionId);
    else this.tabs.set(tab, new Set([sessionId]));
  }

  update(sessions: Session[]): void {
    const next = new Map<string, string>();
    const open = new Set([PROGRESS_TAB, QUESTIONS_TAB]);
    for (const session of sessions) {
      // Changes in ended sessions (such as when restored from saved state) do not count as updates
      const compare = (key: string, content: string, tab: string) => {
        next.set(key, content);
        if (session.connected && this.contents.get(key) !== content) this.add(tab, session.id);
      };
      for (const task of session.tasks) compare(`task:${session.id}/${task.id}`, JSON.stringify(task), PROGRESS_TAB);
      for (const question of session.questions) {
        const onPage = session.panes.some((p) => p.id === question.paneId);
        compare(`question:${question.id}`, '', onPage ? pageKey(session.id, question.paneId!) : QUESTIONS_TAB);
      }
      for (const pane of session.panes) {
        const tab = pageKey(session.id, pane.id);
        open.add(tab);
        compare(`page:${tab}`, `${pane.title}\n${pane.html}`, tab);
      }
    }
    this.contents = next;
    if (!sessions.some((s) => s.questions.length)) this.tabs.delete(QUESTIONS_TAB);
    for (const tab of [...this.tabs.keys()]) if (!open.has(tab)) this.tabs.delete(tab);
  }
}
