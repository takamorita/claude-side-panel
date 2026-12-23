import { randomBytes, randomUUID } from 'node:crypto';
import * as net from 'node:net';
import { cachedOwner, findInstances, forgetOwner, resolveOwner, type Match } from '../discovery';
import { readMessages } from '../lines';
import { type Answer, emptyState, type Instance, proof, sameSecret, type ToBridge, type ToServer } from '../protocol';
import { describeAnswer } from './tools';

const RETRY_MS = 2000;
/** How often to check whether a window with a closer folder open has appeared */
const REVIEW_MS = 5000;
/** How long to wait for a disconnected window to come back from a reload, without moving to a window with a more distant folder */
const RELOAD_WAIT_MS = 15_000;
/** How long Claude waits for a window to come back before the questions waiting for the pane are ended (tests shorten it) */
const GONE_MS = Number(process.env.CLAUDE_SIDE_PANEL_GONE_MS) || RELOAD_WAIT_MS * 2;
const OWNER_RETRY_MS = 60_000;
const HANDSHAKE_MS = 2000;
/** How many delivered notes to keep in the pane */
const MAX_NOTES = 5;

/**
 * The connection to a VSCode window. This side holds the master copy of what is shown and resends all of it on each connect,
 * so the display is restored even after the window reloads.
 */
export class Link {
  readonly state = emptyState();
  onConnectedChange: (connected: boolean) => void = () => {};

  private readonly sessionId = randomUUID();
  private socket: net.Socket | undefined;
  /** The listening port of the connected window */
  private port: number | undefined;
  private depth = -1;
  private lostAt = -Infinity;
  /** Tool calls waiting for an answer */
  private readonly waiting = new Map<string, (answer?: Answer | 'gone') => void>();
  /** Answers that arrived after we stopped waiting. Included in the next tool result */
  private late: string[] = [];
  private connecting: Promise<boolean> | undefined;
  /** The question which window started this Claude, asked only when several windows match */
  private ownerLookup: Promise<boolean> | undefined;
  private ownerRetryAt = 0;

  constructor(
    private readonly cwd: string,
    private readonly insideVSCode: boolean,
  ) {
    forgetOwner(process.ppid); // A new server for this pid: an earlier answer for the pid belongs to another process
  }

  get connected(): boolean {
    return this.socket !== undefined;
  }

  /** From now on, try to connect periodically while disconnected */
  keepConnected(): void {
    setInterval(() => void this.connect(), RETRY_MS).unref();
    setInterval(() => void this.moveToCloser(), REVIEW_MS).unref();
  }

  connect(): Promise<boolean> {
    if (this.connected) return Promise.resolve(true);
    this.connecting ??= this.tryInstances().finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  async publish(): Promise<boolean> {
    if (!this.connected) return this.connect(); // The latest state is sent on connect
    this.sendState();
    return true;
  }

  /**
   * Waits until an answer arrives. If the call is aborted, returns undefined but keeps the question;
   * a later answer is passed on through takeMessages().
   */
  waitForAnswer(questionId: string, signal: AbortSignal): Promise<Answer | 'gone' | undefined> {
    return new Promise((resolve) => {
      const finish = (answer?: Answer | 'gone') => {
        this.waiting.delete(questionId);
        signal.removeEventListener('abort', aborted);
        resolve(answer);
      };
      const aborted = () => finish();
      if (signal.aborted) return resolve(undefined);
      signal.addEventListener('abort', aborted);
      this.waiting.set(questionId, finish);
    });
  }

  /** An answer that arrived while the call was being cancelled: the response is dropped, so it goes with the next tool result */
  answeredLate(question: { text: string }, answer: Answer): void {
    this.late.push(`Answer to your earlier question "${question.text}": ${describeAnswer(answer)}`);
  }

  /** Notes from the user and late answers not yet passed to Claude */
  takeMessages(): string[] {
    const notes = this.state.notes.filter((n) => !n.delivered);
    const messages = [...this.late, ...notes.map((n) => `The user typed this message to you in the pane: ${n.text}\n(Sent from the pane while you work: act on it as if typed in the chat, and say in your reply that you got it.)`)];
    this.late = [];
    for (const note of notes) note.delivered = true;
    this.state.notes = this.state.notes.slice(-MAX_NOTES);
    return messages;
  }

  private onAnswer(questionId: string, answer: Answer): void {
    const question = this.state.questions.find((q) => q.id === questionId);
    if (!question) return;
    this.state.questions = this.state.questions.filter((q) => q !== question);
    const waiter = this.waiting.get(questionId);
    if (waiter) waiter(answer);
    else this.answeredLate(question, answer);
    this.sendState();
  }

  private async tryInstances(): Promise<boolean> {
    const reloading = Date.now() - this.lostAt < RELOAD_WAIT_MS;
    for (const match of await this.candidates()) {
      if (reloading && match.depth < this.depth) continue;
      const socket = await this.handshake(match.instance);
      if (!socket) continue;
      this.use(socket, match);
      this.onConnectedChange(true);
      return true;
    }
    return false;
  }

  /** The windows that may take this Claude, the one that started it first */
  private async candidates(): Promise<Match[]> {
    const matches = findInstances(this.cwd, this.insideVSCode, process.ppid);
    if (matches.length < 2 || cachedOwner(process.ppid) !== undefined) return matches;
    // Not the environment variable: it may be stale (an old terminal) and this answer is the more reliable one
    if (!this.ownerLookup && Date.now() >= this.ownerRetryAt) {
      this.ownerLookup = resolveOwner(process.ppid).then((ok) => {
        if (!ok) {
          this.ownerRetryAt = Date.now() + OWNER_RETRY_MS; // The process list could not be read: try again later
          this.ownerLookup = undefined;
        }
        return ok;
      });
    }
    await this.ownerLookup;
    return findInstances(this.cwd, this.insideVSCode, process.ppid);
  }

  private goneTimer: NodeJS.Timeout | undefined;

  /** Ends the wait of every question: the pane is gone */
  private release(): void {
    if (this.socket) return;
    this.state.questions = [];
    for (const waiter of [...this.waiting.values()]) waiter('gone');
  }

  private use(socket: net.Socket, { instance, depth }: Match): void {
    if (this.socket && this.socket !== socket) this.socket.end(`${JSON.stringify({ type: 'state', state: emptyState() } satisfies ToBridge)}\n`); // Two connections raced: leave nothing in the other window
    clearTimeout(this.goneTimer);
    this.socket = socket;
    this.port = instance.port;
    this.depth = depth;
    socket.on('close', () => {
      if (this.socket !== socket) return; // Already moved to another window
      this.socket = undefined;
      this.lostAt = Date.now();
      this.onConnectedChange(false);
      // No window came back (Claude outlived them all): do not leave a question waiting for a pane that is not there
      this.goneTimer = setTimeout(() => this.release(), GONE_MS);
      this.goneTimer.unref();
    });
    this.sendState();
  }

  /**
   * In cases such as the intended window opening later, we are connected to another window that has a parent folder open.
   * Once the closer window appears, move to it.
   */
  private async moveToCloser(): Promise<void> {
    const old = this.socket;
    if (!old || this.connecting) return;
    const matches = await this.candidates();
    const connected = matches.find((m) => m.instance.port === this.port);
    const current = connected?.depth ?? -1;
    const [best] = matches;
    if (!best || best.instance.port === this.port) return;
    if (best.mine ? connected?.mine : best.depth <= current) return; // Already with the window that started this Claude, or no closer one
    const socket = await this.handshake(best.instance);
    if (!socket) return;
    if (this.socket !== old && this.socket) { // Reconnected while we were waiting
      socket.destroy();
      return;
    }
    const wasConnected = this.socket !== undefined;
    this.use(socket, best);
    if (!wasConnected) this.onConnectedChange(true);
    old.end(`${JSON.stringify({ type: 'state', state: emptyState() } satisfies ToBridge)}\n`); // Leave nothing in the old window
  }

  /**
   * Connect only to the real window: the token is never sent, and the window must answer with the proof for our nonce.
   * Another program listening on the port (e.g. after VS Code closed) gets nothing and can send nothing.
   */
  private handshake(instance: Instance): Promise<net.Socket | undefined> {
    return new Promise((resolve) => {
      if (typeof instance.token !== 'string' || !instance.token) return resolve(undefined); // a damaged discovery file
      const nonce = randomBytes(16).toString('hex');
      let verified = false;
      const socket = net.connect(instance.port, '127.0.0.1');
      const timer = setTimeout(() => socket.destroy(), HANDSHAKE_MS);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => {
        clearTimeout(timer);
        resolve(undefined);
      });
      socket.on('connect', () =>
        write(socket, {
          type: 'hello',
          sessionId: this.sessionId,
          cwd: process.cwd(),
          claudeSessionId: process.env.CLAUDE_CODE_SESSION_ID,
          claudePid: process.ppid,
          since: Math.round(Date.now() - process.uptime() * 1000),
          nonce,
          proof: proof(instance.token, 'client', nonce),
        }),
      );
      readMessages<ToServer>(socket, (message) => {
        if (!verified) {
          if (message.type !== 'welcome' || !sameSecret(message.proof, proof(instance.token, 'bridge', nonce))) {
            socket.destroy();
            return;
          }
          verified = true;
          clearTimeout(timer);
          resolve(socket);
        } else if (message.type === 'dismiss') {
          this.dismiss(message.paneId, message.taskId);
        } else if (message.type === 'answer') {
          this.onAnswer(message.questionId, message.answer);
        } else if (message.type === 'note') {
          this.state.notes.push({ id: randomUUID(), text: message.text, delivered: false });
          this.sendState();
        }
      });
    });
  }

  private dismiss(paneId: string | undefined, taskId: string | undefined): void {
    this.state.panes = this.state.panes.filter((p) => p.id !== paneId);
    this.state.tasks = this.state.tasks.filter((t) => t.id !== taskId);
    this.sendState(); // Overwrite stale content that crossed in transit with the closed state
  }

  private sendState(): void {
    if (this.socket) write(this.socket, { type: 'state', state: this.state });
  }
}

function write(socket: net.Socket, message: ToBridge): void {
  socket.write(`${JSON.stringify(message)}\n`);
}
