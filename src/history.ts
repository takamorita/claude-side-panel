import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from './bridge';
import { writeAtomic } from './files';
import type { Answer, HtmlPane } from './protocol';

/** How many entries are kept, how many versions of one page, and the total size allowed for the saved page versions */
const MAX_ENTRIES = 500;
const MAX_VERSIONS = 10;
const MAX_PAGE_BYTES = 50 * 1024 * 1024;
const MAX_TEXT = 2000;
const MAX_STEPS = 100;
/** A page file that no entry names is deleted once it is this old (another window may have just written it) */
const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;

/** The session id in the key of a page opened from the history (history/<entry id>). MCP session ids are UUIDs */
export const HISTORY_SESSION = 'history';

/** What an answered question was answered with. page: a value picked in the page (not kept) */
export interface HistoryAnswer {
  choices?: string[];
  text?: string;
  page?: boolean;
  closed?: boolean;
}

/** One thing the pane showed. Kept after it is gone from the pane */
export interface HistoryEntry {
  id: string;
  kind: 'page' | 'task' | 'question' | 'note';
  /** When it was shown, or for progress when it last changed */
  at: number;
  /** The Claude session, when known */
  chat?: string;
  /** The page or progress title, the question, or the message */
  title: string;
  /** For a page: the id Claude gave it, and the size of its HTML, which is in history/<id>.html */
  pane?: string;
  size?: number;
  task?: { total: number; done: number; state: string; steps: string[]; note: string };
  answer?: HistoryAnswer;
}

/** As sent to the views: live is true while the pane still shows it */
export type HistoryView = HistoryEntry & { live: boolean };

const hashOf = (...parts: string[]) => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 32);
const clip = (text: unknown) => (typeof text === 'string' ? text.slice(0, MAX_TEXT) : '');

const isStrings = (v: unknown) => Array.isArray(v) && v.every((s) => typeof s === 'string');

/** An entry read from disk that the views can draw */
function validEntry(e: unknown): e is HistoryEntry {
  const x = e as HistoryEntry;
  return !!x && typeof x.id === 'string' && /^[0-9a-f]{32}$/.test(x.id) && typeof x.title === 'string' && Number.isFinite(x.at)
    && ['page', 'task', 'question', 'note'].includes(x.kind)
    && (x.size === undefined || Number.isFinite(x.size))
    && (x.task === undefined || (!!x.task && isStrings(x.task.steps) && Number.isFinite(x.task.done) && Number.isFinite(x.task.total)))
    && (x.answer === undefined || (!!x.answer && (x.answer.choices === undefined || isStrings(x.answer.choices))));
}

interface Saved {
  entries: HistoryEntry[];
  chats: Record<string, string>;
  /** Claude session id -> the one the chat had before (/clear, /resume) */
  before: Record<string, string>;
  /** Deleted entries the pane still shows */
  removed?: string[];
  /** Deleted entries, so another window of this folder does not write them back */
  deleted?: string[];
}

const MAX_DELETED = 1000;
const LOCK_TRIES = 20;
const LOCK_WAIT_MS = 50;
const LOCK_STALE_MS = 10_000;

const strings = (v: unknown) => Object.entries(v && typeof v === 'object' ? v : {}).filter((e): e is [string, string] => typeof e[1] === 'string');

/**
 * A record of what was shown, per workspace: the versions of each page, progress, questions with their answers, and messages.
 * Stays on this computer
 */
export class History {
  private entries = new Map<string, HistoryEntry>();
  /** Claude session id -> the chat's title when last known */
  private titles = new Map<string, string>();
  private before = new Map<string, string>();
  /** Entries deleted while the pane still shows them: not recorded again for as long as it does */
  private removed = new Set<string>();
  private deleted = new Set<string>();
  /** MCP session id -> Claude session id, to notice a chat going on as another one */
  private claudeOf = new Map<string, string>();
  /** Every id this window has held: one read from disk that is not among them was written by another window */
  private seen = new Set<string>();
  /** Entries that came from another window's file */
  private merged = new Set<string>();
  /** Ids of what the pane shows now */
  private live = new Set<string>();
  /** Page key -> the last HTML hashed, so an unchanged page is not hashed on every update */
  private hashed = new Map<string, { html: string; id: string }>();
  private timer: NodeJS.Timeout | undefined;
  /** Goes up whenever what list() or chats() give may have changed */
  revision = 0;
  /** No history was saved yet: the pages of earlier versions can be taken over (see adopt) */
  readonly fresh: boolean;

  constructor(private readonly dir: string) {
    const saved = this.load();
    this.fresh = saved === undefined;
    if (!saved) return;
    for (const e of saved.entries) this.keep(e);
    this.titles = new Map(strings(saved.chats));
    this.before = new Map(strings(saved.before));
    this.deleted = new Set(saved.deleted);
    for (const id of saved.removed ?? []) {
      this.removed.add(id);
      this.seen.add(id);
    }
    this.removeOrphans();
  }

  /** Newest first. With chat, only what was shown in it, also before it went on as another Claude session */
  list(chat?: string): HistoryView[] {
    const chats = new Set<string>();
    for (let id = chat; id !== undefined && !chats.has(id); id = this.before.get(id)) chats.add(id);
    return [...this.entries.values()]
      .filter((e) => chat === undefined || (e.chat !== undefined && chats.has(e.chat)))
      .sort((a, b) => b.at - a.at)
      .map((e) => ({ ...e, live: this.live.has(e.id) }));
  }

  chats(): Record<string, string> {
    return Object.fromEntries(this.titles);
  }

  /** A saved version of a page, with the entry id as its page id */
  page(id: string): HtmlPane | undefined {
    const entry = this.entries.get(id);
    if (entry?.kind !== 'page') return undefined;
    try {
      return { id, title: entry.title, html: fs.readFileSync(this.pageFile(id), 'utf8') };
    } catch {
      return undefined;
    }
  }

  /** Take over a page saved by an earlier version */
  adopt(pane: HtmlPane, at: number, chat?: string): void {
    if (this.addPage(hashOf('page', pane.id, pane.html), pane, at, chat)) this.changed();
  }

  /** Keep the titles of the chats, which are only known while their tabs are open. True if one was new */
  nameChats(chats: { id?: string; title: string }[]): boolean {
    let changed = false;
    for (const { id, title } of chats) {
      if (!id || !title || this.titles.get(id) === title) continue;
      this.titles.set(id, title);
      changed = true;
    }
    if (changed) this.changed();
    return changed;
  }

  /** Record what the sessions show now. Called on every change */
  record(sessions: Session[], now = Date.now()): void {
    let changed = false;
    const live = new Set<string>();
    const hashed = new Map<string, { html: string; id: string }>();
    const note = (id: string, entry: () => Omit<HistoryEntry, 'id'>, update: (e: HistoryEntry) => boolean) => {
      live.add(id);
      if (this.removed.has(id)) return;
      const known = this.entries.get(id);
      if (!known) {
        this.keep({ id, ...entry() });
        changed = true;
      } else changed = update(known) || changed;
    };
    for (const s of sessions) {
      const chat = s.claudeSessionId;
      const previous = this.claudeOf.get(s.id);
      if (chat) {
        this.claudeOf.set(s.id, chat);
        if (previous && previous !== chat) {
          this.before.delete(previous); // Back to an earlier one (/resume): no loop
          this.before.set(chat, previous);
          changed = true;
        }
      }
      // The first chat seen stays: after /clear the session belongs to a new one, but this was shown in the old one
      const owned = (e: HistoryEntry) => (e.chat === undefined && chat !== undefined ? ((e.chat = chat), true) : false);
      for (const pane of s.panes) {
        const key = `${s.id}/${pane.id}`;
        const last = this.hashed.get(key);
        const id = last?.html === pane.html ? last.id : hashOf('page', pane.id, pane.html);
        hashed.set(key, { html: pane.html, id });
        live.add(id);
        if (this.removed.has(id)) continue;
        const known = this.entries.get(id);
        if (!known) changed = this.addPage(id, pane, now, chat) || changed;
        else {
          if (known.title !== clip(pane.title)) ((known.title = clip(pane.title)), (changed = true));
          changed = owned(known) || changed;
        }
      }
      for (const t of s.tasks) {
        const task = { total: t.total, done: t.done, state: t.state, steps: t.steps.slice(0, MAX_STEPS).map(clip), note: clip(t.note) };
        note(hashOf('task', t.id, String(t.startedAt)), () => ({ kind: 'task', at: t.updatedAt, chat, title: clip(t.title), task }), (e) => {
          const same = e.title === clip(t.title) && JSON.stringify(e.task) === JSON.stringify(task);
          if (!same) Object.assign(e, { title: clip(t.title), task, at: t.updatedAt });
          return owned(e) || !same;
        });
      }
      for (const q of s.questions) note(hashOf('question', q.id), () => ({ kind: 'question', at: now, chat, title: clip(q.text) }), owned);
      for (const n of s.notes) note(hashOf('note', n.id), () => ({ kind: 'note', at: now, chat, title: clip(n.text) }), owned);
    }
    const liveChanged = live.size !== this.live.size || [...live].some((id) => !this.live.has(id));
    this.live = live;
    this.hashed = hashed;
    for (const id of this.removed) if (!live.has(id)) ((this.removed.delete(id)), (changed = true));
    if (changed) this.changed();
    else if (liveChanged) this.revision++;
  }

  answered(questionId: string, answer: Answer): void {
    const entry = this.entries.get(hashOf('question', questionId));
    if (!entry) return;
    entry.answer = {
      ...(answer.choices?.length ? { choices: answer.choices.map(clip) } : {}),
      ...(answer.text ? { text: clip(answer.text) } : {}),
      ...(answer.page !== undefined ? { page: true } : {}),
      ...(answer.closed ? { closed: true } : {}),
    };
    this.changed();
  }

  /** Delete one entry. Only what is over: not on screen, or progress that has finished */
  delete(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || (this.live.has(id) && !(entry.kind === 'task' && entry.task?.state !== 'running'))) return;
    if (this.live.has(id)) this.removed.add(id);
    this.entries.delete(id);
    this.deleted.add(id);
    if (entry.kind === 'page') this.remove(this.pageFile(id));
    this.changed();
  }

  /** The file an entry is in: a page's own HTML, otherwise the index. Written first, so it is up to date */
  file(id?: string): string | undefined {
    this.flush();
    const file = id !== undefined && this.entries.get(id)?.kind === 'page' ? this.pageFile(id) : this.indexFile;
    return fs.existsSync(file) ? file : undefined;
  }

  /** Delete everything, chat titles included. What the pane shows now is recorded again */
  clear(sessions: Session[]): void {
    for (const id of this.entries.keys()) this.deleted.add(id);
    this.entries.clear();
    this.titles.clear();
    this.before.clear();
    this.removed.clear();
    this.live.clear();
    this.hashed.clear();
    this.remove(this.pagesDir);
    this.remove(`${this.indexFile}.broken`);
    this.record(sessions);
    this.changed();
    this.flush(false); // Written at once, without taking back what is on disk
  }

  /** Write what is pending. Also called on shutdown. merge: keep what other windows of this folder added meanwhile */
  flush(merge = true): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const unlock = this.lock();
    try {
      if (merge) {
        const other = this.load();
        for (const id of other?.deleted ?? []) {
          this.deleted.add(id);
          if (!this.live.has(id) && this.entries.delete(id)) this.revision++;
        }
        for (const e of other?.entries ?? []) {
          if (this.deleted.has(e.id)) continue;
          // Another window owns this entry: its copy on disk is the newer one (an answered question, a finished task), so take it over ours
          if (this.merged.has(e.id)) {
            if (JSON.stringify(this.entries.get(e.id)) !== JSON.stringify(e)) {
              this.entries.set(e.id, e);
              this.revision++;
            }
            continue;
          }
          if (this.seen.has(e.id)) continue;
          this.keep(e);
          this.merged.add(e.id);
          const title = e.chat === undefined ? undefined : other!.chats[e.chat];
          if (title && !this.titles.has(e.chat!)) this.titles.set(e.chat!, title);
          this.revision++;
        }
      }
      fs.mkdirSync(this.dir, { recursive: true });
      const saved: Saved = { entries: [...this.entries.values()], chats: this.chats(), before: Object.fromEntries(this.before), removed: [...this.removed], deleted: [...this.deleted].filter((id) => !this.entries.has(id)).slice(-MAX_DELETED) };
      writeAtomic(this.indexFile, JSON.stringify(saved));
    } catch (e) {
      console.error('Side Panel: could not save the history', e);
    } finally {
      unlock();
    }
  }

  /**
   * Two windows of one folder flush at about the same time: take turns, so neither takes back what the other just wrote.
   * Best effort: after a second of waiting it goes on without the lock.
   */
  private lock(): () => void {
    const file = path.join(this.dir, 'history.lock');
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      for (let i = 0; i < LOCK_TRIES; i++) {
        try {
          fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
          return () => fs.rmSync(file, { force: true });
        } catch {
          if (Date.now() - fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs! > LOCK_STALE_MS) fs.rmSync(file, { force: true });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_WAIT_MS);
        }
      }
    } catch {
      // No folder to lock in: the write will fail and say so
    }
    return () => {};
  }

  private keep(entry: HistoryEntry): void {
    this.entries.set(entry.id, entry);
    this.seen.add(entry.id);
  }

  /** undefined: there is no history, or it cannot be read. A broken file is kept aside, not overwritten */
  private load(): Saved | undefined {
    let text: string;
    try {
      text = fs.readFileSync(this.indexFile, 'utf8');
    } catch {
      return undefined;
    }
    try {
      const saved = JSON.parse(text) as Partial<Saved>;
      if (!Array.isArray(saved.entries)) throw new Error('no entries');
      return { entries: saved.entries.filter(validEntry), chats: Object.fromEntries(strings(saved.chats)), before: Object.fromEntries(strings(saved.before)), removed: Array.isArray(saved.removed) ? saved.removed.filter((id) => typeof id === 'string') : [], deleted: Array.isArray(saved.deleted) ? saved.deleted.filter((id) => typeof id === 'string') : [] };
    } catch (e) {
      console.error('Side Panel: the history file is broken and was set aside', e);
      try {
        fs.renameSync(this.indexFile, `${this.indexFile}.broken`);
      } catch {
        // Left as it is
      }
      return undefined;
    }
  }

  /** Page files no entry names (the window closed before the index was written) */
  private removeOrphans(): void {
    try {
      for (const name of fs.readdirSync(this.pagesDir)) {
        const file = path.join(this.pagesDir, name);
        if (!this.entries.has(name.replace(/\.html$/, '')) && Date.now() - fs.statSync(file).mtimeMs > ORPHAN_AGE_MS) this.remove(file);
      }
    } catch {
      // No pages saved yet
    }
  }

  /** Deleting can fail on Windows while another program holds the file; that must not stop the pane */
  private remove(target: string): void {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (e) {
      console.error('Side Panel: could not delete from the history', e);
    }
  }

  private addPage(id: string, pane: HtmlPane, at: number, chat?: string): boolean {
    if (this.entries.has(id)) return false;
    try {
      fs.mkdirSync(this.pagesDir, { recursive: true });
      writeAtomic(this.pageFile(id), pane.html);
    } catch (e) {
      console.error('Side Panel: could not save a page to the history', e);
      return false;
    }
    this.keep({ id, kind: 'page', at, chat, title: clip(pane.title), pane: pane.id, size: Buffer.byteLength(pane.html) });
    return true;
  }

  private changed(): void {
    this.revision++;
    this.prune();
    this.timer ??= setTimeout(() => this.flush(), 500);
  }

  /** Forget old versions of a page first, then the oldest of all. Never what the pane shows now (it would only be recorded again) */
  private prune(): void {
    const before = this.entries.size;
    const drop = (e: HistoryEntry) => {
      this.entries.delete(e.id);
      // A page file that another window wrote belongs to that window, which may still show it. Ours go, and the others are told
      if (e.kind === 'page' && !this.merged.has(e.id)) {
        this.remove(this.pageFile(e.id));
        this.deleted.add(e.id);
      }
    };
    const oldest = () => [...this.entries.values()].sort((a, b) => a.at - b.at);
    const versions = new Map<string, number>();
    for (const e of oldest().reverse()) { // Newest first: a page that changes often keeps only its latest ones
      if (e.kind !== 'page') continue;
      const page = `${e.chat ?? ''}\0${e.pane ?? e.id}`;
      versions.set(page, (versions.get(page) ?? 0) + 1);
      if (versions.get(page)! > MAX_VERSIONS && !this.live.has(e.id)) drop(e);
    }
    let count = this.entries.size;
    let bytes = [...this.entries.values()].reduce((sum, e) => sum + (e.size ?? 0), 0);
    if (count > MAX_ENTRIES || bytes > MAX_PAGE_BYTES) {
      for (const e of oldest()) {
        if (count <= MAX_ENTRIES && bytes <= MAX_PAGE_BYTES) break;
        if (this.live.has(e.id) || (count <= MAX_ENTRIES && !e.size)) continue;
        drop(e);
        count--;
        bytes -= e.size ?? 0;
      }
    }
    if (this.entries.size === before) return;
    const used = new Set([...this.entries.values()].map((e) => e.chat));
    for (const id of this.titles.keys()) if (!used.has(id)) this.titles.delete(id); // An open chat is named again
  }

  private get indexFile(): string {
    return path.join(this.dir, 'history.json');
  }

  private get pagesDir(): string {
    return path.join(this.dir, 'history');
  }

  private pageFile(id: string): string {
    return path.join(this.pagesDir, `${id.replace(/[^0-9a-f]/g, '')}.html`);
  }
}
