import * as path from 'node:path';
import type { ActivityEvent, Usage } from './protocol';

/** The current state. thinking: working without a tool; idle: waiting for input */
export type ActivityState = 'thinking' | 'tool' | 'permission' | 'compacting' | 'idle';

/** The status of one Claude Code session, as shown on screen */
export interface SessionActivity {
  session: string;
  /** Name of the folder being worked in */
  folder: string;
  /** The full path of the folder, to pair the session with its MCP server (see groups.ts) */
  cwd?: string;
  startedAt: number;
  state: ActivityState;
  /** When the current state began */
  since: number;
  /** The running tool: the one started last */
  tool?: { name: string; text?: string; since: number; count: number };
  /** The text of the permission request */
  asking?: string;
  agents: number;
  /** Running subagents and the ones that finished a moment ago. At most MAX_SHOWN_AGENTS */
  subagents: SubagentRow[];
  /** How many more running subagents there are than subagents holds */
  moreAgents: number;
  usage?: Usage;
  failed?: boolean;
  updatedAt: number;
}

/** One subagent, as shown on screen */
export interface SubagentRow {
  id: string;
  type: string;
  /** What it was asked to do. Matched to the Agent tool call of the main agent on a best-effort basis */
  description?: string;
  startedAt: number;
  endedAt?: number;
  /** The tool it runs now: the one started last */
  tool?: { name: string; text?: string; startedAt: number };
}

interface Row extends SubagentRow {
  tools: Map<string, { name: string; text?: string; startedAt: number }>;
  /** An Agent tool call was claimed for it (it may have had no description), so none is looked up again */
  matched: boolean;
  /** Time of the last event from it */
  lastAt: number;
  /** Its SubagentStart arrived. False for a row made from a tool event (e.g. a fork, which may never report a start) */
  started: boolean;
}

interface Spawn {
  type?: string;
  desc?: string;
  at: number;
}

interface Running {
  name: string;
  text?: string;
  since: number;
}

interface Entry {
  view: SessionActivity;
  /** Time of the event that last changed the state. An older event that arrives later does not revert the state */
  stateAt: number;
  usageAt: number;
  tools: Map<string, Running>;
  /** Tools and subagents whose end arrived before their start */
  ended: Set<string>;
  rows: Map<string, Row>;
  /** The id the main agent's own hooks carry, when it is known (see the Agent call guard in add) */
  mainAgent?: string;
  /** Agent tool calls of the main agent that no SubagentStart has claimed yet, oldest first */
  spawns: Spawn[];
}

/** How many sessions to show status for */
const MAX_SESSIONS = 5;
/** A session that receives nothing for this long is treated as ended and removed */
const STALE_MS = 12 * 60 * 60 * 1000;
const MAX_ENDED = 200;
/** Subagent rows on screen: finished ones stay for this long, at most this many */
const DONE_SHOW_MS = 60_000;
const MAX_DONE = 3;
const MAX_SHOWN_AGENTS = 8;
/** Rows kept in memory, tools per row, and waiting Agent tool calls */
const MAX_ROWS = 50;
const MAX_ROW_TOOLS = 20;
const MAX_SPAWNS = 20;
/** An Agent tool call can be claimed by a SubagentStart only this soon after */
const SPAWN_TTL_MS = 30_000;
/** Hooks run concurrently, so a start may carry a time slightly before the Agent call that caused it */
const SPAWN_JITTER_MS = 2000;
/** A subagent that sends nothing for this long is treated as gone (its stop was lost) */
const AGENT_STALE_MS = 30 * 60 * 1000;
/** The same for a subagent with a tool running (a long command, a permission prompt) */
const AGENT_BUSY_STALE_MS = 3 * 60 * 60 * 1000;

/** Combines events from the hooks into the current status of each session. Does not depend on vscode. */
export class Activity {
  private readonly entries = new Map<string, Entry>();
  /** When each session that ended did, so a late event of it does not bring it back */
  private readonly endedAt = new Map<string, number>();

  /**
   * Newest session first, by when it was first seen. The order never changes because of activity, so the screen does not jump.
   * (Bridge.list() orders the MCP sessions the same way.)
   */
  list(now = Date.now()): SessionActivity[] {
    for (const [id, entry] of this.entries) {
      if (now - entry.view.updatedAt > STALE_MS) this.entries.delete(id);
      else if (entry.rows.size) refresh(entry, now);
    }
    return [...this.entries.values()].map((e) => e.view).sort((a, b) => b.startedAt - a.startedAt || a.session.localeCompare(b.session));
  }

  /** True if the status changed */
  add(event: ActivityEvent): boolean {
    if (typeof event?.session !== 'string' || !event.session || typeof event.at !== 'number') return false;
    if (event.kind === 'end') {
      this.endedAt.delete(event.session);
      this.endedAt.set(event.session, event.at);
      if (this.endedAt.size > MAX_ENDED) this.endedAt.delete(this.endedAt.keys().next().value!);
      return this.entries.delete(event.session);
    }
    // A Stop or a notification that arrives after the end of its session must not bring the session back
    if (event.at <= (this.endedAt.get(event.session) ?? -Infinity)) return false;
    const entry = this.entry(event);
    const { view } = entry;
    view.updatedAt = Math.max(view.updatedAt, event.at);
    // The project folder (CLAUDE_PROJECT_DIR) when the hook knows it, else the first working folder seen
    const folder = event.project || (view.cwd ? undefined : event.cwd);
    if (folder) {
      view.cwd = folder;
      view.folder = path.basename(folder);
    }
    const newer = event.at >= entry.stateAt;
    const set = (state: ActivityState) => {
      if (!newer) return;
      entry.stateAt = event.at;
      if (view.state !== state) view.since = event.at;
      view.state = state;
      if (state !== 'permission') view.asking = undefined;
      if (state !== 'idle') view.failed = undefined;
    };
    if (event.usage && event.at >= entry.usageAt) {
      entry.usageAt = event.at;
      // The end of a turn counts the whole transcript, or says nothing of the totals when it is too large: then the old totals are stale
      view.usage = event.kind === 'stop' ? { ...event.usage } : { ...view.usage, ...event.usage };
    }
    switch (event.kind) {
      case 'start':
        set('idle');
        break;
      case 'prompt':
        if (newer) entry.tools.clear(); // An older event must not empty the list while the state stays
        set('thinking');
        break;
      case 'tool':
        // Subagents cannot start subagents, so an Agent call that carries an agent id comes from the main agent
        if (event.inAgent && event.spawn && typeof event.agent === 'string' && event.agent) {
          entry.mainAgent = event.agent;
          entry.rows.delete(event.agent);
        }
        if (inSubagent(entry, event)) {
          this.agentTool(entry, event);
          break;
        }
        if (event.id && entry.ended.delete(event.id)) break;
        entry.tools.set(event.id ?? String(event.at), { name: event.tool ?? '?', text: event.text, since: event.at });
        set('tool');
        if (event.spawn && typeof event.spawn === 'object') this.spawned(entry, event);
        break;
      case 'toolDone':
        if (inSubagent(entry, event)) {
          this.agentToolDone(entry, event);
          break;
        }
        if (event.id && !entry.tools.delete(event.id)) remember(entry.ended, event.id);
        if (entry.tools.size === 0 && (view.state === 'tool' || view.state === 'permission')) set('thinking');
        break;
      case 'permission':
        set('permission');
        if (newer) view.asking = event.text;
        break;
      case 'idle':
        if (view.state === 'thinking' || view.state === 'idle') set('idle'); // A notification during a tool does not change it
        break;
      case 'stop':
        if (newer) entry.tools.clear();
        set('idle');
        if (newer) view.failed = event.failed;
        break;
      case 'compact':
        set('compacting');
        break;
      case 'agentStart':
        if (typeof event.id !== 'string' || !event.id) break;
        if (entry.ended.has(`gone:${event.id}`)) break;
        if (entry.ended.delete(`agent:${event.id}`)) {
          remember(entry.ended, `gone:${event.id}`); // Its stop came first: it is already over, and late events of it must not make a row
          break;
        }
        if (entry.rows.get(event.id)?.endedAt !== undefined) break; // A duplicate start after its stop
        this.agentStarted(entry, event);
        break;
      case 'agentStop':
        if (typeof event.id !== 'string' || !event.id) break;
        if (!entry.rows.has(event.id)) remember(entry.ended, `agent:${event.id}`);
        this.agentStopped(entry, event);
        break;
      default:
        return false;
    }
    refresh(entry, Math.max(event.at, view.updatedAt));
    const running = [...entry.tools.values()].sort((a, b) => b.since - a.since);
    view.tool = running.length ? { ...running[0], count: running.length } : undefined;
    return true;
  }

  /** SubagentStart: create the row (it may exist already, made by an earlier tool event) and look for its description */
  private agentStarted(entry: Entry, event: ActivityEvent): void {
    const id = event.id!;
    const type = clip(event.text, MAX_TYPE);
    let row = entry.rows.get(id);
    if (row) {
      row.startedAt = Math.min(row.startedAt, event.at);
      if (type) row.type = type;
    } else {
      row = newRow(id, type ?? '', event.at);
      entry.rows.set(id, row);
    }
    row.started = true;
    row.lastAt = Math.max(row.lastAt, event.at);
    claim(entry, row, event.at);
    limitRows(entry);
  }

  private agentStopped(entry: Entry, event: ActivityEvent): void {
    const row = entry.rows.get(event.id!);
    if (!row || row.endedAt !== undefined) return;
    row.endedAt = Math.max(event.at, row.startedAt);
    row.lastAt = Math.max(row.lastAt, event.at);
    row.tools.clear();
  }

  /** A tool started inside a subagent. Without a row yet (its start is late), make one */
  private agentTool(entry: Entry, event: ActivityEvent): void {
    const row = this.agentRow(entry, event);
    if (!row) return;
    if (event.id && entry.ended.delete(event.id)) return; // Its end came first
    const name = clip(event.tool, MAX_TOOL) ?? '?';
    row.tools.set(event.id ?? String(event.at), { name, text: clip(event.text, MAX_TOOL_TEXT), startedAt: event.at });
    if (row.tools.size > MAX_ROW_TOOLS) row.tools.delete(row.tools.keys().next().value!);
  }

  private agentToolDone(entry: Entry, event: ActivityEvent): void {
    const row = this.agentRow(entry, event);
    if (!row) return;
    if (event.id && !row.tools.delete(event.id)) remember(entry.ended, event.id);
  }

  /** The live row of the subagent the event came from, made if missing. Undefined if there is no usable id or it is over */
  private agentRow(entry: Entry, event: ActivityEvent): Row | undefined {
    const id = event.agent;
    if (typeof id !== 'string' || !id) return undefined;
    if (entry.ended.has(`agent:${id}`) || entry.ended.has(`gone:${id}`)) return undefined; // It is over already
    let row = entry.rows.get(id);
    if (!row) {
      row = newRow(id, clip(event.agentType, MAX_TYPE) ?? '', event.at);
      entry.rows.set(id, row);
      claim(entry, row, event.at); // A fork has no start of its own, so it must take its own Agent call here
      limitRows(entry);
    } else if (!row.type) {
      row.type = clip(event.agentType, MAX_TYPE) ?? '';
    }
    if (row.endedAt !== undefined) return undefined;
    row.lastAt = Math.max(row.lastAt, event.at);
    return row;
  }

  /** The main agent called the Agent/Task tool. Give the description to a subagent that started already, else queue it */
  private spawned(entry: Entry, event: ActivityEvent): void {
    const type = clip(event.spawn?.type, MAX_TYPE);
    const spawn: Spawn = { type, desc: clip(event.spawn?.desc, MAX_DESC), at: event.at };
    expireSpawns(entry, event.at);
    // The start arrived first (hooks run concurrently): the oldest row still without a description that is not too old
    const late = [...entry.rows.values()]
      .filter((r) => r.started && !r.matched && r.startedAt >= spawn.at - SPAWN_JITTER_MS && r.startedAt - spawn.at <= SPAWN_TTL_MS && (!type || !r.type || r.type === type))
      .sort((a, b) => a.startedAt - b.startedAt)[0];
    if (late) {
      late.matched = true;
      if (spawn.desc) late.description = spawn.desc;
      return;
    }
    entry.spawns.push(spawn);
    if (entry.spawns.length > MAX_SPAWNS) entry.spawns.shift();
  }

  private entry(event: ActivityEvent): Entry {
    let entry = this.entries.get(event.session);
    if (!entry) {
      const view: SessionActivity = {
        session: event.session,
        folder: '',
        cwd: undefined,
        startedAt: event.at,
        state: 'idle',
        since: event.at,
        agents: 0,
        subagents: [],
        moreAgents: 0,
        updatedAt: event.at,
      };
      entry = { view, stateAt: 0, usageAt: 0, tools: new Map(), ended: new Set(), rows: new Map(), spawns: [] };
      this.entries.set(event.session, entry);
      // Over the limit: forget the sessions that were active least recently, those waiting for the user first (never the new one)
      const others = [...this.entries.values()].map((e) => e.view).filter((v) => v !== view);
      others.sort((a, b) => Number(b.state === 'idle') - Number(a.state === 'idle') || a.updatedAt - b.updatedAt);
      for (const v of others.slice(0, Math.max(0, this.entries.size - MAX_SESSIONS))) this.entries.delete(v.session);
    }
    return entry;
  }
}

function remember(set: Set<string>, id: string): void {
  set.add(id);
  if (set.size > MAX_ENDED) set.delete(set.values().next().value!);
}

const MAX_TYPE = 60;
const MAX_DESC = 120;
const MAX_TOOL = 60;
const MAX_TOOL_TEXT = 80;

/** A short single-line string, or undefined if it is not a non-empty string */
function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.replace(/\s+/g, ' ').trim().slice(0, max) || undefined;
}

function newRow(id: string, type: string, at: number): Row {
  return { id, type, startedAt: at, tools: new Map(), matched: false, lastAt: at, started: false };
}

/** Whether the tool event came from a subagent (not from the main agent, whose own id is known once it called Agent) */
function inSubagent(entry: Entry, event: ActivityEvent): boolean {
  return !!event.inAgent && !(entry.mainAgent !== undefined && event.agent === entry.mainAgent);
}

/** Give the row the description of the oldest waiting Agent call that fits it */
function claim(entry: Entry, row: Row, at: number): void {
  if (row.matched) return;
  const spawn = takeSpawn(entry, row.type, at);
  if (!spawn) return;
  row.matched = true;
  if (spawn.desc) row.description = spawn.desc;
}

function expireSpawns(entry: Entry, at: number): void {
  entry.spawns = entry.spawns.filter((s) => at - s.at <= SPAWN_TTL_MS);
}

/** The oldest waiting Agent tool call for a subagent of this type: the same type first, then one that named no type */
function takeSpawn(entry: Entry, type: string, at: number): Spawn | undefined {
  expireSpawns(entry, at);
  const fits = (s: Spawn) => s.at <= at + SPAWN_JITTER_MS;
  let index = type ? entry.spawns.findIndex((s) => fits(s) && s.type === type) : -1;
  if (index < 0) index = entry.spawns.findIndex((s) => fits(s) && !s.type);
  if (index < 0 && !type) index = entry.spawns.findIndex(fits);
  return index < 0 ? undefined : entry.spawns.splice(index, 1)[0];
}

/** Keep the number of rows in memory bounded: finished rows go first, then the oldest running ones */
function limitRows(entry: Entry): void {
  while (entry.rows.size > MAX_ROWS) {
    const rows = [...entry.rows.values()];
    const done = rows.filter((r) => r.endedAt !== undefined).sort((a, b) => a.endedAt! - b.endedAt!);
    const victim = done[0] ?? rows.sort((a, b) => a.startedAt - b.startedAt)[0];
    entry.rows.delete(victim.id);
  }
}

/** Drop old rows and rebuild what the screen gets */
function refresh(entry: Entry, now: number): void {
  const forget = (row: Row) => {
    entry.rows.delete(row.id);
    if (row.endedAt !== undefined) remember(entry.ended, `gone:${row.id}`); // A late event of it must not bring it back
  };
  const rows = [...entry.rows.values()];
  for (const row of rows) if (row.endedAt === undefined && now - row.lastAt > (row.tools.size ? AGENT_BUSY_STALE_MS : AGENT_STALE_MS)) forget(row);
  const done = rows.filter((r) => r.endedAt !== undefined).sort((a, b) => b.endedAt! - a.endedAt!);
  done.forEach((row, i) => {
    if (i >= MAX_DONE || now - row.endedAt! > DONE_SHOW_MS) forget(row);
  });
  // Start order. A finished row stays in its slot (shown as done) until it times out, instead of moving below the running ones
  const ordered = [...entry.rows.values()].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  const running = ordered.filter((r) => r.endedAt === undefined).length;
  const shown = ordered.slice(0, MAX_SHOWN_AGENTS);
  entry.view.agents = running;
  entry.view.moreAgents = Math.max(0, running - shown.filter((r) => r.endedAt === undefined).length);
  entry.view.subagents = shown.map((r) => {
    const tool = [...r.tools.values()].sort((a, b) => b.startedAt - a.startedAt)[0];
    return { id: r.id, type: r.type, description: r.description, startedAt: r.startedAt, endedAt: r.endedAt, tool: tool && { ...tool } };
  });
}
