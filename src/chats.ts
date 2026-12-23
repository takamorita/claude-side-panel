/**
 * Which Claude Code chat is in front, for chats opened as editor tabs. Does not depend on vscode.
 *
 * All of this relies on undocumented Claude Code behaviour (checked with the VS Code extension 2.1.337):
 * the tab label is the session title cut to 25 characters, repeated labels get trailing spaces, and the
 * transcript (JSONL) holds "ai-title" and "custom-title" records. When anything does not fit, no chat is chosen
 * and the pane shows everything.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** The label of a chat tab without a title */
export const NO_TITLE = 'Claude Code';
/** Titles are repeated all through a transcript, so only its end is read */
const TAIL_BYTES = 256 << 10;
/** How soon to look again for a transcript that was not found. Doubles each time, up to the maximum */
const LOOK_AGAIN_MS = 5000;
const LOOK_AGAIN_MAX_MS = 5 * 60_000;

/** How Claude Code cuts a title for the tab */
export const tabLabel = (title: string) => (title.length > 25 ? `${title.substring(0, 24)}…` : title);

export const clean = (text: string) => text.replace(/\p{Cf}/gu, '').replace(/[\s\p{Cc}]+/gu, ' ').trim();

/**
 * The session shown by the tab with this label, only when there is no doubt.
 * labels: the labels of all Claude chat tabs (the active one included). titles: session id -> title.
 */
export function matchChat(label: string, labels: string[], titles: Map<string, string>): string | undefined {
  const wanted = clean(label);
  if (!wanted || wanted === NO_TITLE) return undefined;
  if (labels.filter((l) => clean(l) === wanted).length > 1) return undefined; // Two chats with the same title
  const found = [...titles].filter(([, title]) => clean(tabLabel(title)) === wanted);
  return found.length === 1 ? found[0][0] : undefined;
}

/**
 * Whether what an MCP session shows belongs to the chat. A session of unknown owner (a server before 0.9.9) is shown while it is
 * connected, except with strict: a view of one chat's own shows that chat alone, and the pane shows the unknown ones.
 */
export function inChat(session: { claudeSessionId?: string; connected: boolean }, chat: string, strict = false): boolean {
  return session.claudeSessionId ? session.claudeSessionId === chat : !strict && session.connected;
}

export const isSessionId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,100}$/.test(value);

interface Transcript {
  file?: string;
  /** Read up to here (the end of the last whole line) */
  offset: number;
  /** The size when last read: unchanged means nothing to read */
  size?: number;
  custom?: string;
  ai?: string;
  /** When to look for the file again, and how long the last wait was */
  lookAt: number;
  wait: number;
}

/** The titles of sessions, read from their transcripts. Only what was added since the last look is read */
export class Titles {
  private readonly known = new Map<string, Transcript>();

  constructor(private readonly configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')) {}

  /** A hook told where the transcript is. Only a file named after the session is accepted */
  note(session: string, file: unknown): void {
    if (!isSessionId(session) || typeof file !== 'string' || !path.isAbsolute(file) || path.basename(file) !== `${session}.jsonl`) return;
    const entry = this.entry(session);
    if (entry.file === file) return;
    Object.assign(entry, { file, offset: 0, size: undefined, custom: undefined, ai: undefined });
  }

  /** Forget the sessions that are no longer known */
  keep(sessions: Set<string>): void {
    for (const id of this.known.keys()) if (!sessions.has(id)) this.known.delete(id);
  }

  title(session: string, now = Date.now()): string | undefined {
    if (!isSessionId(session)) return undefined;
    const entry = this.entry(session);
    if (!entry.file && now >= entry.lookAt) {
      entry.file = this.find(session);
      entry.wait = Math.min(entry.wait ? entry.wait * 2 : LOOK_AGAIN_MS, LOOK_AGAIN_MAX_MS);
      entry.lookAt = now + entry.wait;
    }
    if (entry.file) read(entry);
    return entry.custom ?? entry.ai;
  }

  private entry(session: string): Transcript {
    let entry = this.known.get(session);
    if (!entry) this.known.set(session, (entry = { offset: 0, lookAt: -Infinity, wait: 0 }));
    return entry;
  }

  /** Without hooks, look in every project folder */
  private find(session: string): string | undefined {
    const projects = path.join(this.configDir, 'projects');
    try {
      for (const dir of fs.readdirSync(projects)) {
        const file = path.join(projects, dir, `${session}.jsonl`);
        if (fs.existsSync(file)) return file;
      }
    } catch {
      // No transcripts
    }
    return undefined;
  }
}

function read(entry: Transcript): void {
  let text: string;
  try {
    const size = fs.statSync(entry.file!).size;
    if (size === entry.size) return;
    if (size < entry.offset) Object.assign(entry, { offset: 0, custom: undefined, ai: undefined }); // Rewritten
    const start = Math.max(entry.offset, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const fd = fs.openSync(entry.file!, 'r');
    try {
      fs.readSync(fd, buffer, 0, buffer.length, start);
    } finally {
      fs.closeSync(fd);
    }
    entry.size = size;
    const end = buffer.lastIndexOf(10) + 1; // A line still being written is read next time
    if (!end) {
      if (buffer.length >= TAIL_BYTES) entry.offset = size; // One huge line: not a title
      return;
    }
    entry.offset = start + end;
    text = buffer.toString('utf8', 0, end);
  } catch {
    return;
  }
  for (const line of text.split('\n')) {
    if (!line.includes('-title"')) continue;
    try {
      const record = JSON.parse(line) as { type?: string; customTitle?: unknown; aiTitle?: unknown };
      if (record.type === 'custom-title' && typeof record.customTitle === 'string') entry.custom = record.customTitle || undefined;
      else if (record.type === 'ai-title' && typeof record.aiTitle === 'string' && record.aiTitle) entry.ai = record.aiTitle;
    } catch {
      // e.g. the first line when reading from the middle
    }
  }
}
