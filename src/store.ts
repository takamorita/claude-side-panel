import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from './bridge';
import { writeAtomic } from './files';
import { type HtmlPane, normalizeState, type Task } from './protocol';

/** How many closed pages to keep in history */
const MAX_HISTORY = 50;

export interface SavedPage {
  key: string;
  id: string;
  title: string;
  updatedAt: number;
}

interface Index {
  /** task is the shape used up to 0.4 */
  sessions: { id: string; tasks?: Task[]; task?: Task | null; panes: string[]; claude?: string }[];
  pages: SavedPage[];
}

export const pageKey = (sessionId: string, paneId: string) => `${sessionId}/${paneId}`;

/** A page as shown: its id and the Claude chat of its session, when known */
export interface PageRef {
  id: string;
  chat?: string;
}

/** Page key -> page, for every page the sessions show */
export const pageIds = (sessions: { id: string; claudeSessionId?: string; panes: { id: string }[] }[]) =>
  new Map<string, PageRef>(sessions.flatMap((s) => s.panes.map((p) => [pageKey(s.id, p.id), { id: p.id, chat: s.claudeSessionId }] as const)));

/**
 * Pages that went on under a new key: a key that disappeared while one with the same page id appeared, which is how
 * a new session shows a page again. One of the same chat is preferred, and each new key continues one old key only.
 * before and after come from pageIds. Returns old key -> new key.
 */
export function movedPages(before: Map<string, PageRef>, after: Map<string, PageRef>): Map<string, string> {
  const added = [...after].filter(([key]) => !before.has(key));
  const moved = new Map<string, string>();
  const taken = new Set<string>();
  for (const [oldKey, page] of before) {
    if (after.has(oldKey)) continue;
    const fits = added.filter(([key, ref]) => ref.id === page.id && !taken.has(key));
    const match = fits.find(([, ref]) => page.chat !== undefined && ref.chat === page.chat) ?? fits[0];
    if (!match) continue;
    taken.add(match[0]);
    moved.set(oldKey, match[0]);
  }
  return moved;
}

/**
 * What the user entered in a page. Not sent to Claude.
 * hash is of the page's HTML when this was recorded (computed by the view). If the page is replaced, the view does not use it.
 */
export interface PageState {
  hash: string;
  /** Values of the form fields (JSON) */
  fields?: string;
  /** Value the page stored with claudeSidePanel.setState (JSON) */
  data?: string;
  /** An answer picked in the page but not yet sent */
  answer?: { question: string; json: string };
  at: number;
}

/** How many pages keep their input state, and the size allowed per page */
const MAX_STATES = 100;
export const MAX_STATE_SIZE = 200_000;

const isString = (v: unknown, max = MAX_STATE_SIZE): v is string => typeof v === 'string' && v.length <= max;

function validState(v: unknown): PageState | undefined {
  const s = v as PageState;
  if (!s || typeof s !== 'object' || !isString(s.hash, 100) || typeof s.at !== 'number') return undefined;
  if (s.fields !== undefined && !isString(s.fields)) return undefined;
  if (s.data !== undefined && !isString(s.data)) return undefined;
  if (s.answer !== undefined && !(s.answer && isString(s.answer.question, 1000) && isString(s.answer.json))) return undefined;
  const state: PageState = { hash: s.hash, at: s.at };
  if (s.fields !== undefined) state.fields = s.fields;
  if (s.data !== undefined) state.data = s.data;
  if (s.answer !== undefined) state.answer = { question: s.answer.question, json: s.answer.json };
  return JSON.stringify(state).length <= MAX_STATE_SIZE ? state : undefined;
}

/**
 * Saves what is shown to a folder per workspace.
 * Progress updates are frequent, so HTML, which can be large, goes in separate files written only when it changes.
 */
export class Store {
  private index: Index = { sessions: [], pages: [] };
  /** For pages being shown, the content last saved */
  private readonly written = new Map<string, HtmlPane>();
  /** Page key -> input state. Changes on every check, so it is written in a batch a little later */
  private states = new Map<string, PageState>();
  private stateTimer: NodeJS.Timeout | undefined;

  /** Pages kept in memory when nothing is saved to disk */
  private readonly memory = new Map<string, HtmlPane>();

  /**
   * persist false: nothing is read or written. For windows with no folder, which share one storage folder: two of them
   * would delete each other's pages when they prune, and keep only the index of whichever wrote last
   */
  constructor(private readonly dir: string, private readonly persist = true) {
    if (persist) this.restore();
  }

  private restore(): void {
    try {
      const saved = JSON.parse(fs.readFileSync(this.statesFile, 'utf8')) as Record<string, unknown>;
      for (const [key, value] of Object.entries(saved)) {
        const state = validState(value);
        if (state) this.states.set(key, state);
      }
    } catch {
      // First run, or the file is broken
    }
    try {
      const { sessions, pages } = JSON.parse(fs.readFileSync(this.indexFile, 'utf8')) as Partial<Index>;
      this.index = {
        sessions: (Array.isArray(sessions) ? sessions : []).filter((s) => typeof s?.id === 'string' && Array.isArray(s.panes)),
        pages: (Array.isArray(pages) ? pages : []).filter((p) => typeof p?.key === 'string' && typeof p.title === 'string'),
      };
    } catch {
      // First run, or the file is broken: start empty
    }
  }

  /** What was shown last time. Newest session first. */
  load(): Session[] {
    return this.index.sessions.map(({ id, tasks, task, panes, claude }) => ({
      id,
      connected: false,
      ...(typeof claude === 'string' ? { claudeSessionId: claude } : {}),
      ...normalizeState({ tasks, task, panes: panes.map((key) => this.read(key)).filter((p) => p !== undefined) }),
    }));
  }

  read(key: string): HtmlPane | undefined {
    const page = this.index.pages.find((p) => p.key === key);
    if (!page) return undefined;
    if (!this.persist) return this.memory.get(key);
    try {
      return { id: page.id, title: page.title, html: fs.readFileSync(this.pageFile(key), 'utf8') };
    } catch {
      return undefined;
    }
  }

  /** Newest first */
  history(): SavedPage[] {
    return [...this.index.pages].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  save(sessions: Session[], now = Date.now()): void {
    if (this.persist) fs.mkdirSync(this.pagesDir, { recursive: true });
    const shown = new Set<string>();
    for (const session of sessions) {
      for (const pane of session.panes) {
        const key = pageKey(session.id, pane.id);
        shown.add(key);
        this.savePage(key, pane, now);
      }
    }
    for (const key of this.written.keys()) if (!shown.has(key)) this.written.delete(key);

    this.index.sessions = sessions.map((s) => ({
      id: s.id,
      tasks: s.tasks,
      claude: s.claudeSessionId,
      panes: s.panes.map((p) => pageKey(s.id, p.id)),
    }));
    this.prune(MAX_HISTORY);
    this.writeIndex();
  }

  /** Delete saved pages, except those being shown */
  clearHistory(): void {
    fs.rmSync(this.browserFile, { force: true });
    this.prune(0);
    this.writeIndex();
  }

  private savePage(key: string, pane: HtmlPane, now: number): void {
    const last = this.written.get(key) ?? this.read(key);
    if (!this.persist) this.memory.set(key, pane);
    else if (last?.html !== pane.html) writeAtomic(this.pageFile(key), pane.html);
    this.written.set(key, pane); // if the write failed, it is written again on the next save
    if (last && last.html === pane.html && last.title === pane.title) return;
    this.index.pages = [
      ...this.index.pages.filter((p) => p.key !== key),
      { key, id: pane.id, title: pane.title, updatedAt: now },
    ];
  }

  /** Input state sent from the view. Anything malformed is dropped */
  setState(key: unknown, value: unknown): void {
    const state = validState(value);
    if (!isString(key, 2000) || !state) return;
    this.states.delete(key); // put the newest at the end
    this.states.set(key, state);
    for (const old of this.states.keys()) {
      if (this.states.size <= MAX_STATES) break;
      this.states.delete(old);
    }
    clearTimeout(this.stateTimer);
    this.stateTimer = setTimeout(() => this.flush(), 500);
  }

  /** A page that goes on under a new key (see movedPages) keeps what was entered in it. The old key keeps its copy for history */
  copyStates(moved: Map<string, string>): void {
    let changed = false;
    for (const [oldKey, newKey] of moved) {
      const state = this.states.get(oldKey);
      if (!state || this.states.has(newKey)) continue;
      this.states.set(newKey, state);
      changed = true;
    }
    for (const old of this.states.keys()) {
      if (this.states.size <= MAX_STATES) break;
      this.states.delete(old);
    }
    if (!changed) return;
    clearTimeout(this.stateTimer);
    this.stateTimer = setTimeout(() => this.flush(), 500);
  }

  statesFor(keys: Iterable<string>): Record<string, PageState> {
    const found: Record<string, PageState> = {};
    for (const key of keys) {
      const state = this.states.get(key);
      if (state) found[key] = state;
    }
    return found;
  }

  /** Write the pending input state. Also called on shutdown */
  flush(): void {
    clearTimeout(this.stateTimer);
    this.stateTimer = undefined;
    if (!this.persist) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      writeAtomic(this.statesFile, JSON.stringify(Object.fromEntries(this.states)));
    } catch (e) {
      console.error('Side Panel: could not save the page input state', e);
    }
  }

  private prune(keep: number): void {
    const shown = new Set(this.index.sessions.flatMap((s) => s.panes));
    const old = this.history().filter((p) => !shown.has(p.key)).slice(keep);
    if (old.length === 0) return;
    const removed = new Set(old.map((p) => p.key));
    this.index.pages = this.index.pages.filter((p) => !removed.has(p.key));
    for (const key of removed) {
      this.memory.delete(key);
      if (this.persist) fs.rmSync(this.pageFile(key), { force: true });
    }
    let changed = false;
    for (const key of removed) changed = this.states.delete(key) || changed;
    if (changed) this.flush();
  }

  private writeIndex(): void {
    if (!this.persist) return;
    writeAtomic(this.indexFile, JSON.stringify(this.index));
  }

  /** The file that "Open in browser" writes */
  get browserFile(): string {
    return path.join(this.dir, 'browser.html');
  }

  private get statesFile(): string {
    return path.join(this.dir, 'states.json');
  }

  private get indexFile(): string {
    return path.join(this.dir, 'index.json');
  }

  private get pagesDir(): string {
    return path.join(this.dir, 'pages');
  }

  private pageFile(key: string): string {
    // key contains a string chosen by Claude, so don't use it as a file name as is
    return path.join(this.pagesDir, `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.html`);
  }
}
