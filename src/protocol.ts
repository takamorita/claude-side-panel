/** Data exchanged between the extension (bridge) and the MCP server. Sent as one JSON per line. */

import { createHmac, timingSafeEqual } from 'node:crypto';

export interface Task {
  /** Tells progress bars apart when one session shows several */
  id: string;
  title: string;
  total: number;
  done: number;
  /** If not empty, its length equals total */
  steps: string[];
  note: string;
  state: 'running' | 'done' | 'failed';
  startedAt: number;
  updatedAt: number;
}

export interface HtmlPane {
  id: string;
  title: string;
  html: string;
}

export interface Question {
  id: string;
  text: string;
  options: { label: string; description?: string }[];
  /** More than one option can be picked */
  multiple: boolean;
  /** Answered while looking at this page. The page can also return the answer. */
  paneId?: string;
}

/** Options, free text, or a value from the page (or a combination). closed means it was closed without an answer. */
export interface Answer {
  choices?: string[];
  text?: string;
  page?: unknown;
  closed?: boolean;
}

/** A short message to Claude while it works */
export interface Note {
  id: string;
  text: string;
  /** Delivered to Claude in a tool result */
  delivered: boolean;
}

/** Everything one Claude Code session shows. Sent whole on every change. */
export interface SessionState {
  tasks: Task[];
  panes: HtmlPane[];
  questions: Question[];
  notes: Note[];
}

export const emptyState = (): SessionState => ({ tasks: [], panes: [], questions: [], notes: [] });

/** Servers and saved data up to 0.4 hold a single progress in task */
export function normalizeState(raw: Partial<SessionState> & { task?: Omit<Task, 'id'> | null }): SessionState {
  return {
    tasks: list(raw.tasks) ?? (raw.task ? [{ ...raw.task, id: MAIN_TASK }] : []),
    panes: list(raw.panes) ?? [],
    questions: list(raw.questions) ?? [],
    notes: list(raw.notes) ?? [],
  };
}

const list = <T>(value: T[] | undefined): T[] | undefined => (Array.isArray(value) ? value : undefined);

export const MAIN_TASK = 'main';

/** Tokens counted from the conversation transcript. context is the amount in context as of the last response */
export interface Usage {
  context: number;
  /** Totals for the whole session. Only when the transcript is small enough to read */
  input?: number;
  output?: number;
}

/** Claude's current activity, reported by a Claude Code hook. session is the Claude Code session id */
export interface ActivityEvent {
  session: string;
  cwd?: string;
  /** CLAUDE_PROJECT_DIR of the hook: the project folder, which does not change when Claude changes directory. Used to pair the session with its MCP server */
  project?: string;
  /** When the hook started. Hooks run concurrently, so this may not match the order of arrival */
  at: number;
  /** The Claude Code process (CLAUDE_PID), to know which MCP server belongs to this session */
  pid?: number;
  /** Where the conversation transcript is, to read the session's title */
  transcript?: string;
  kind: 'start' | 'end' | 'prompt' | 'tool' | 'toolDone' | 'permission' | 'idle' | 'stop' | 'compact' | 'agentStart' | 'agentStop';
  /** The tool call id, or the subagent id */
  id?: string;
  tool?: string;
  /** A short description of the tool's input, the subagent type, or the permission request text */
  text?: string;
  /** The event happened inside a subagent */
  inAgent?: boolean;
  /** For a tool event inside a subagent: the subagent's id and type */
  agent?: string;
  agentType?: string;
  /** For the main agent's Agent/Task tool start: what it asked for (never the prompt). Matched to the SubagentStart that follows */
  spawn?: { type?: string; desc?: string };
  failed?: boolean;
  usage?: Usage;
}

/**
 * Both sides prove they know the window's token (from the discovery file, readable only by this user) without sending it:
 * the connecting side sends a fresh nonce with proof(token, 'client', nonce), and the window answers with proof(token, 'bridge', nonce).
 * So a process that took over the port after the window closed neither learns the token nor passes as the window.
 */
export function proof(token: string, role: 'client' | 'bridge', nonce: string): string {
  return createHmac('sha256', token).update(`side-panel ${role} ${nonce}`).digest('hex');
}

/** Compare a received proof or token in constant time */
export function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type ToBridge =
  /** From the MCP server. token instead of nonce and proof is the form servers before 0.9.4 send; still accepted from them */
  | { type: 'hello'; sessionId: string; /** The folder the server runs in: the project of its Claude Code session */ cwd?: string; nonce?: string; proof?: string; token?: string;
      /** CLAUDE_CODE_SESSION_ID when the server started (goes stale after /clear), its parent process (Claude Code) and when it started */
      claudeSessionId?: string; claudePid?: number; since?: number }
  | { type: 'state'; state: SessionState }
  /** From a hook: proves the token first; the event follows after the welcome */
  | { type: 'auth'; nonce: string; proof: string }
  /** A hook's entry. The connection ends after it. Hooks before 0.9.4 sent it first, with token. Hooks before the work log was removed also sent `event`, which is ignored */
  | { type: 'log'; token?: string; activity?: ActivityEvent };

export type ToServer =
  /** proof answers the nonce of hello or auth */
  | { type: 'welcome'; proof?: string }
  /** The user closed it in the pane */
  | { type: 'dismiss'; paneId?: string; taskId?: string }
  | { type: 'answer'; questionId: string; answer: Answer }
  | { type: 'note'; text: string };

/** Contents of the file in which each VS Code window writes where it listens */
export interface Instance {
  pid: number;
  port: number;
  token: string;
  workspaceFolders: string[];
}
