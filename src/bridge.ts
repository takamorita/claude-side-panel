import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import { isSessionId } from './chats';
import { writeInstance } from './discovery';
import { readMessages } from './lines';
import { type ActivityEvent, type Answer, type HtmlPane, normalizeState, proof, sameSecret, type SessionState, type Task, type ToBridge, type ToServer } from './protocol';

export interface Session extends SessionState {
  id: string;
  connected: boolean;
  /** The folder its MCP server runs in (the project of the Claude Code session), to pair it with the hook activity */
  cwd?: string;
  /** When it first connected. Orders the sessions on screen */
  startedAt?: number;
  /** The Claude Code session it belongs to. Unknown for servers before this was sent */
  claudeSessionId?: string;
}

/** The Claude Code process behind a connection */
interface Origin {
  session?: string;
  pid?: number;
  since: number;
}

/** Claude Code process id, the session its hooks last reported and when */
export type Processes = [number, { session: string; at: number }][];

/** How many processes to remember the current session of */
const MAX_PROCESSES = 50;
/** A hook that ran before the server started belonged to an earlier process with the same number */
const SINCE_SLACK_MS = 5000;

/** How many sessions to keep after disconnecting so their results can still be read */
const MAX_DISCONNECTED = 3;
const MAX_TEXT = 20_000;
/** Answers larger than this are refused by the view (pane.html) before sending */
const MAX_PAGE_ANSWER = 100_000;
/** How many sessions to remember closed pages for while disconnected */
const MAX_DISMISSED = 20;
/** Connections that have not proved the token: how many may be open at once, how long, and how long a line may be */
const MAX_UNPROVEN = 16;
const AUTH_MS = 2000;
const MAX_UNPROVEN_LINE = 4096;

/** Accepts connections from MCP servers and holds what every session shows. Does not depend on vscode. */
export class Bridge {
  private readonly token = randomBytes(24).toString('hex');
  private readonly sessions = new Map<string, Session>();
  private readonly sockets = new Map<string, net.Socket>();
  private readonly origins = new Map<string, Origin>();
  /** Claude Code process -> the session its hooks last reported */
  private readonly current = new Map<number, { session: string; at: number }>();
  /** Things closed while the session was disconnected. On reconnect, close them if the same ones arrive */
  private readonly dismissed = new Map<string, { pane?: HtmlPane; task?: Task }[]>();
  private readonly server = net.createServer((socket) => this.accept(socket));
  /** Connections that have not proved they know the token yet */
  private unproven = 0;
  private instanceFile: string | undefined;
  private disposed = false;

  constructor(
    private readonly onChange: (sessions: Session[]) => void,
    private readonly onActivity: (event: ActivityEvent) => void = () => {},
  ) {}

  /** Show saved content again as finished sessions (newest first) */
  restore(sessions: Session[]): void {
    for (const session of [...sessions].reverse()) this.sessions.set(session.id, session);
    this.changed();
  }

  async start(workspaceFolders: string[]): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.server.on('error', (e) => console.error('Side Panel:', e)); // A later error (for example no more file handles) must not go unhandled
    this.setWorkspaceFolders(workspaceFolders);
  }

  setWorkspaceFolders(workspaceFolders: string[]): void {
    const { port } = this.server.address() as net.AddressInfo;
    this.instanceFile = writeInstance({ pid: process.pid, port, token: this.token, workspaceFolders });
  }

  /** Newest session first */
  list(): Session[] {
    return [...this.sessions.values()].reverse();
  }

  /** Told when a process moves to another session, to save the map across window reloads */
  onProcesses: (processes: Processes) => void = () => {};

  /** The map saved before a reload: without it, a server that reconnects after /clear would bring back its stale id */
  seed(processes: unknown): void {
    if (!Array.isArray(processes)) return;
    for (const item of processes.slice(-MAX_PROCESSES)) {
      const [pid, value] = Array.isArray(item) ? item : [];
      if (Number.isInteger(pid) && isSessionId(value?.session) && typeof value.at === 'number') this.current.set(pid, { session: value.session, at: value.at });
    }
  }

  /**
   * A hook reported which session a Claude Code process is in. The id an MCP server got from its environment goes stale
   * when the process starts a new session (/clear, /resume), so what the hooks say wins.
   */
  adopt({ pid, session, at, kind }: ActivityEvent): void {
    if (typeof pid !== 'number' || !isSessionId(session) || typeof at !== 'number' || kind === 'end') return; // The end of the old session may arrive after the start of the new one
    const known = this.current.get(pid);
    if ((known?.at ?? 0) > at) return;
    this.current.delete(pid);
    this.current.set(pid, { session, at });
    if (this.current.size > MAX_PROCESSES) this.current.delete(this.current.keys().next().value!);
    if (known?.session !== session) this.onProcesses([...this.current]);
    let changed = false;
    for (const s of this.sessions.values()) {
      const id = s.connected ? this.claudeOf(s.id) : undefined;
      if (id === undefined || id === s.claudeSessionId) continue;
      s.claudeSessionId = id;
      changed = true;
    }
    if (changed) this.changed();
  }

  private claudeOf(sessionId: string): string | undefined {
    const origin = this.origins.get(sessionId);
    if (!origin) return undefined;
    const hooked = origin.pid === undefined ? undefined : this.current.get(origin.pid);
    return hooked && hooked.at >= origin.since - SINCE_SLACK_MS ? hooked.session : origin.session;
  }

  dismiss(sessionId: string, { paneId, taskId }: { paneId?: string; taskId?: string }): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const pane = session.panes.find((p) => p.id === paneId);
    const task = session.tasks.find((t) => t.id === taskId);
    if (paneId !== undefined) session.panes = session.panes.filter((p) => p.id !== paneId);
    if (taskId !== undefined) session.tasks = session.tasks.filter((t) => t.id !== taskId);
    if (!this.send(sessionId, { type: 'dismiss', paneId, taskId })) {
      const list = this.dismissed.get(sessionId) ?? [];
      this.dismissed.delete(sessionId); // re-insert so the most recently used goes last
      this.dismissed.set(sessionId, [...list, { pane, task }]);
      if (this.dismissed.size > MAX_DISMISSED) this.dismissed.delete(this.dismissed.keys().next().value!);
    }
    this.changed();
  }

  /** Pass on only answers to questions Claude is asking. Values from a page are also checked for size. */
  answer(sessionId: string, questionId: string, answer: Answer, onSent?: (checked: Answer) => void): void {
    const session = this.sessions.get(sessionId);
    const question = session?.questions.find((q) => q.id === questionId);
    if (!session || !question) return;
    const checked: Answer = {
      choices: answer.choices?.filter((c) => question.options.some((o) => o.label === c)),
      text: answer.text?.slice(0, MAX_TEXT),
      closed: answer.closed === true || undefined,
    };
    if (answer.page !== undefined) {
      if (question.paneId === undefined || JSON.stringify(answer.page).length > MAX_PAGE_ANSWER) return;
      checked.page = answer.page;
    }
    if (!this.send(sessionId, { type: 'answer', questionId, answer: checked })) return;
    onSent?.(checked); // Before the change is announced, so it already has the answer
    session.questions = session.questions.filter((q) => q !== question);
    this.changed();
  }

  /** Delivery shows up in the notes of the state the server sends back */
  note(sessionId: string, text: string): void {
    if (text.trim()) this.send(sessionId, { type: 'note', text: text.trim().slice(0, MAX_TEXT) });
  }

  dispose(): void {
    this.disposed = true;
    if (this.instanceFile) fs.rmSync(this.instanceFile, { force: true });
    for (const socket of this.sockets.values()) socket.destroy();
    this.server.close();
  }

  private accept(socket: net.Socket): void {
    let sessionId: string | undefined;
    let cwd: string | undefined;
    /** A hook that proved the token: its next message is its event */
    let hook: 'proven' | 'done' | undefined;
    if (this.unproven >= MAX_UNPROVEN) return void socket.destroy(); // A flood of connections that never prove anything
    this.unproven++;
    let counted = true;
    const proved = () => {
      if (counted) this.unproven--;
      counted = false;
    };
    const authTimer = setTimeout(() => socket.destroy(), AUTH_MS);
    socket.on('error', () => socket.destroy());
    const log = (message: ToBridge) => {
      socket.end();
      if (message.type !== 'log') return;
      if (message.activity) this.onActivity(message.activity);
    };

    readMessages<ToBridge>(socket, (message) => {
      if (hook === 'done') return;
      if (hook === 'proven') {
        hook = 'done';
        log(message);
        return;
      }
      if (sessionId === undefined) {
        if (message.type === 'log' && sameSecret(message.token, this.token)) {
          proved();
          hook = 'done';
          log(message); // a hook before 0.9.4
          return;
        }
        if (message.type === 'auth' && this.isProven(message.nonce, message.proof)) {
          proved();
          hook = 'proven';
          send(socket, { type: 'welcome', proof: proof(this.token, 'bridge', message.nonce) });
          return;
        }
        const proven = message.type === 'hello' && this.isProven(message.nonce, message.proof);
        const legacy = message.type === 'hello' && sameSecret(message.token, this.token); // a server before 0.9.4
        if (message.type !== 'hello' || typeof message.sessionId !== 'string' || !(proven || legacy)) {
          socket.destroy();
          return;
        }
        clearTimeout(authTimer);
        proved();
        sessionId = message.sessionId;
        cwd = typeof message.cwd === 'string' ? message.cwd.slice(0, 1000) : undefined;
        this.sockets.get(sessionId)?.destroy();
        this.sockets.set(sessionId, socket);
        this.origins.set(sessionId, {
          session: isSessionId(message.claudeSessionId) ? message.claudeSessionId : undefined,
          pid: Number.isInteger(message.claudePid) ? message.claudePid : undefined,
          since: typeof message.since === 'number' ? message.since : Date.now(),
        });
        send(socket, proven ? { type: 'welcome', proof: proof(this.token, 'bridge', message.nonce!) } : { type: 'welcome' });
      } else if (message.type === 'state') {
        const state = normalizeState(message.state);
        for (const { pane, task } of this.dismissed.get(sessionId) ?? []) {
          // Even with the same id, keep what Claude newly showed after it was closed
          const samePane = state.panes.find((p) => p.id === pane?.id && p.html === pane.html);
          const sameTask = state.tasks.find((t) => t.id === task?.id && t.startedAt === task.startedAt);
          if (!samePane && !sameTask) continue;
          state.panes = state.panes.filter((p) => p !== samePane);
          state.tasks = state.tasks.filter((t) => t !== sameTask);
          send(socket, { type: 'dismiss', paneId: samePane?.id, taskId: sameTask?.id });
        }
        this.dismissed.delete(sessionId);
        this.sessions.set(sessionId, { id: sessionId, connected: true, cwd, claudeSessionId: this.claudeOf(sessionId), startedAt: this.sessions.get(sessionId)?.startedAt ?? Date.now(), ...state });
        this.supersede(state.panes.map((p) => p.id));
        this.changed();
      }
    }, () => (sessionId === undefined && hook === undefined ? MAX_UNPROVEN_LINE : Infinity));

    socket.on('close', () => {
      clearTimeout(authTimer);
      proved();
      if (sessionId === undefined || this.sockets.get(sessionId) !== socket) return;
      this.sockets.delete(sessionId);
      this.origins.delete(sessionId);
      const session = this.sessions.get(sessionId);
      if (session) Object.assign(session, { connected: false, questions: [], notes: [] }); // no one left to answer
      this.changed();
    });
  }

  private send(sessionId: string, message: ToServer): boolean {
    const socket = this.sockets.get(sessionId);
    if (socket) send(socket, message);
    return socket !== undefined;
  }

  /** The peer knows the token: it sent the proof for its own nonce */
  private isProven(nonce: unknown, given: unknown): nonce is string {
    return typeof nonce === 'string' && nonce.length >= 16 && nonce.length <= 128 && sameSecret(given, proof(this.token, 'client', nonce));
  }

  /** When a page with the same id arrives anew (e.g. after a reload), withdraw the old one from finished sessions */
  private supersede(paneIds: string[]): void {
    for (const s of this.sessions.values()) {
      if (!s.connected) s.panes = s.panes.filter((p) => !paneIds.includes(p.id));
    }
  }

  private changed(): void {
    if (this.disposed) return;
    for (const [id, s] of this.sessions) {
      if (!s.connected && s.tasks.length === 0 && s.panes.length === 0) this.sessions.delete(id);
    }
    const disconnected = [...this.sessions.values()].filter((s) => !s.connected);
    for (const s of disconnected.slice(0, -MAX_DISCONNECTED)) this.sessions.delete(s.id);
    this.onChange(this.list());
  }
}

function send(socket: net.Socket, message: ToServer): void {
  socket.write(`${JSON.stringify(message)}\n`);
}
