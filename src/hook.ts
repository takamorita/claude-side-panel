import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { findInstances, hasOwnerEntry, isInsideVSCode, resolveOwner } from './discovery';
import { readMessages } from './lines';
import { type ActivityEvent, type Instance, proof, sameSecret, type ToBridge, type ToServer, type Usage } from './protocol';

/**
 * Launched by Claude Code hooks on each tool use and at the start and end of each response.
 * Whatever happens, it exits silently so it never gets in the way of Claude's work.
 */
/** The hook runs async with a 10 second limit of its own (see registration.ts); a lookup of the owner window (discovery.ts) needs up to 6 */
const TIMEOUT_MS = 9000;
const MAX_TEXT = 200;
/** Limits for the subagent fields of an activity event */
const MAX_AGENT_TYPE = 60;
const MAX_AGENT_DESC = 120;
/** The tools with which the main agent starts a subagent */
const SPAWN_TOOLS = /^(Agent|Task)$/;
/** The context size is counted by reading only the end of the transcript */
const TAIL_BYTES = 1 << 20;
/** For transcripts larger than this, the whole-session total is not counted */
const MAX_TRANSCRIPT = 64 << 20;

export interface HookInput {
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: Record<string, unknown>;
  duration_ms?: number;
  task_id?: string;
  task_subject?: string;
  notification_type?: string;
  message?: string;
  agent_id?: string;
  agent_type?: string;
}

const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const short = (text: string | undefined, max = MAX_TEXT) => (text ? text.replace(/\s+/g, ' ').trim().slice(0, max) : undefined);

/** A short description of what the tool does, shown like "Bash: npm test" */
function describe(input: HookInput): string | undefined {
  const tool = input.tool_input ?? {};
  const file = str(tool.file_path) ?? str(tool.notebook_path);
  if (file) return path.basename(file);
  if (SPAWN_TOOLS.test(input.tool_name ?? '')) return short(str(tool.description), 80); // Never the prompt
  return short(str(tool.description) ?? str(tool.command) ?? str(tool.pattern) ?? str(tool.url) ?? str(tool.query) ?? str(tool.prompt) ?? str(tool.skill), 80);
}

/** What the main agent asked its new subagent for: only the type and the short description, not the prompt */
function spawnOf(input: HookInput): { type?: string; desc?: string } | undefined {
  if (!SPAWN_TOOLS.test(input.tool_name ?? '')) return undefined; // Subagents cannot start subagents, so even with an agent_id this is the main agent's call
  const tool = input.tool_input ?? {};
  return { type: short(str(tool.subagent_type), MAX_AGENT_TYPE), desc: short(str(tool.description), MAX_AGENT_DESC) };
}

export function toActivity(input: HookInput, readUsage: (full: boolean) => Usage | undefined = () => undefined): ActivityEvent | undefined {
  const session = input.session_id;
  if (!session) return undefined;
  const pid = Number(process.env.CLAUDE_PID);
  const where = { ...(Number.isInteger(pid) && pid > 0 ? { pid } : {}), ...(str(input.transcript_path) ? { transcript: input.transcript_path!.slice(0, 1000) } : {}) };
  const base = { ...where, session, cwd: input.cwd, project: str(process.env.CLAUDE_PROJECT_DIR)?.slice(0, 1000), at: Date.now(), inAgent: input.agent_id ? true : undefined };
  // Which subagent a tool event belongs to (the id and type only; no prompt or reply is forwarded)
  const agent = input.agent_id ? { agent: str(input.agent_id)?.slice(0, 100), agentType: short(str(input.agent_type), MAX_AGENT_TYPE) } : {};
  switch (input.hook_event_name) {
    case 'SessionStart':
      return { ...base, kind: 'start' };
    case 'SessionEnd':
      return { ...base, kind: 'end' };
    case 'UserPromptSubmit':
      return { ...base, kind: 'prompt' };
    case 'PreToolUse':
      return { ...base, ...agent, kind: 'tool', id: input.tool_use_id, tool: short(input.tool_name, 100), text: describe(input), spawn: spawnOf(input) };
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return {
        ...base,
        ...agent,
        kind: 'toolDone',
        id: input.tool_use_id,
        tool: short(input.tool_name, 100),
        failed: input.hook_event_name === 'PostToolUseFailure' || undefined,
        usage: input.agent_id ? undefined : readUsage(false),
      };
    case 'Notification':
      if (input.notification_type === 'permission_prompt') return { ...base, kind: 'permission', text: short(input.message) };
      if (input.notification_type === 'idle_prompt') return { ...base, kind: 'idle' };
      return undefined;
    case 'Stop':
    case 'StopFailure':
      return { ...base, kind: 'stop', failed: input.hook_event_name === 'StopFailure' || undefined, usage: readUsage(true) };
    case 'PreCompact':
      return { ...base, kind: 'compact' };
    case 'SubagentStart':
    case 'SubagentStop':
      return { ...base, inAgent: undefined, kind: input.hook_event_name === 'SubagentStart' ? 'agentStart' : 'agentStop', id: str(input.agent_id)?.slice(0, 100), text: short(str(input.agent_type), MAX_AGENT_TYPE) };
    default:
      return undefined;
  }
}

interface Line {
  type?: string;
  isSidechain?: boolean;
  message?: { id?: string; usage?: Record<string, unknown> };
}

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/**
 * From the transcript (JSONL), counts the context size as of the last response and the total for the whole session.
 * One response is split across several lines that share the same usage, so each response id is counted only once.
 */
export function readUsage(file: string | undefined, full: boolean): Usage | undefined {
  if (!file) return undefined;
  let text: string;
  try {
    const size = fs.statSync(file).size;
    const whole = full && size <= MAX_TRANSCRIPT;
    const start = whole ? 0 : Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buffer, 0, buffer.length, start);
    } finally {
      fs.closeSync(fd);
    }
    text = buffer.toString('utf8');
    full = whole;
  } catch {
    return undefined;
  }
  const seen = new Map<string, Record<string, unknown>>();
  let last: Record<string, unknown> | undefined;
  for (const raw of text.split('\n')) {
    if (!raw.includes('"usage"')) continue;
    let line: Line;
    try {
      line = JSON.parse(raw) as Line;
    } catch {
      continue; // e.g. the first line when reading from the middle
    }
    const usage = line.message?.usage;
    if (line.type !== 'assistant' || line.isSidechain || !usage || typeof usage !== 'object') continue;
    last = usage;
    if (line.message?.id) seen.set(line.message.id, usage);
  }
  if (!last) return undefined;
  const input = (u: Record<string, unknown>) => count(u.input_tokens) + count(u.cache_creation_input_tokens) + count(u.cache_read_input_tokens);
  const result: Usage = { context: input(last) + count(last.output_tokens) };
  if (full) {
    result.input = [...seen.values()].reduce((sum, u) => sum + input(u), 0);
    result.output = [...seen.values()].reduce((sum, u) => sum + count(u.output_tokens), 0);
  }
  return result;
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as HookInput;
  const cwd = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const claude = Number(process.env.CLAUDE_PID);
  let matches = findInstances(cwd, isInsideVSCode(), claude);
  if (matches.length === 0) return; // No window has this folder open (or not started in VS Code): do nothing, not even read the transcript
  const activity = toActivity(input, (full) => readUsage(input.transcript_path, full));
  if (!activity) return;
  // Several windows could take this Claude and nothing is known about its owner yet (the MCP server has not looked, or is off): look here
  if (matches.length > 1 && !hasOwnerEntry(claude) && (await resolveOwner(claude))) matches = findInstances(cwd, isInsideVSCode(), claude);
  // The first window may be a stale file whose pid another process now has: go on to the next one when it does not answer
  for (const { instance } of matches) if (await deliver(instance, activity)) return;
}

/** Sends the entry to one window. false when that window did not prove itself */
async function deliver(instance: Instance, activity: ActivityEvent): Promise<boolean> {
  if (typeof instance.token !== 'string' || !instance.token) return false;
  // Send the entry only after the window has proved it knows the token (see proof in protocol.ts),
  // so a program that took over the port after the window closed does not receive it
  const nonce = randomBytes(16).toString('hex');
  const auth: ToBridge = { type: 'auth', nonce, proof: proof(instance.token, 'client', nonce) };
  const message: ToBridge = { type: 'log', activity };
  return new Promise<boolean>((resolve) => {
    let delivered = false;
    const socket = net.connect(instance.port, '127.0.0.1', () => socket.write(`${JSON.stringify(auth)}\n`));
    socket.setTimeout(2000, () => socket.destroy()); // A port that never answers: give up, so the next window is tried
    socket.on('error', () => resolve(false));
    socket.on('close', () => resolve(delivered));
    let answered = false;
    readMessages<ToServer>(socket, (reply) => {
      if (answered) return;
      answered = true;
      if (reply.type === 'welcome' && sameSecret(reply.proof, proof(instance.token!, 'bridge', nonce))) {
        delivered = true;
        socket.end(`${JSON.stringify(message)}\n`);
      } else socket.destroy();
    });
  });
}

if (require.main === module) {
  setTimeout(() => process.exit(0), TIMEOUT_MS).unref();
  main().catch(() => {}).finally(() => process.exit(0));
}
