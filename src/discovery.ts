import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeAtomic } from './files';
import type { Instance } from './protocol';

export function dataDir(): string {
  return process.env.CLAUDE_SIDE_PANEL_HOME || path.join(os.homedir(), '.claude-side-panel');
}

function instancesDir(): string {
  return path.join(dataDir(), 'instances');
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function writeInstance(instance: Instance): string {
  fs.mkdirSync(instancesDir(), { recursive: true, mode: 0o700 });
  const file = path.join(instancesDir(), `${instance.pid}.json`);
  writeAtomic(file, JSON.stringify(instance), 0o600);
  return file;
}

/** The list of live windows. Cleans up files left behind by crashes here. */
export function readInstances(): Instance[] {
  let names: string[];
  try {
    names = fs.readdirSync(instancesDir());
  } catch {
    return [];
  }
  const result: Instance[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(instancesDir(), name);
    try {
      const instance = JSON.parse(fs.readFileSync(file, 'utf8')) as Instance;
      if (isAlive(instance.pid)) result.push(instance);
      else fs.rmSync(file, { force: true });
    } catch {
      // Deleted while reading, or corrupt: ignore it
    }
  }
  return result;
}

function normalize(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function contains(parent: string, child: string): boolean {
  const rel = path.relative(normalize(parent), normalize(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The target after following symbolic links and the like. If it cannot be followed, returns the path unchanged. */
export function real(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/**
 * Claude Code is running inside VSCode (in the chat view or the integrated terminal).
 * tmux and the like replace TERM_PROGRAM, so the variables this extension puts in its terminals count too
 */
export const isInsideVSCode = () =>
  process.env.TERM_PROGRAM === 'vscode' ||
  process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-vscode' ||
  Number(process.env.CLAUDE_SIDE_PANEL_INSTANCE) > 0 ||
  Boolean(process.env.VSCODE_IPC_HOOK_CLI);

export interface Match {
  instance: Instance;
  /** The larger it is, the closer the open folder is to cwd */
  depth: number;
  /** The window that started this Claude (see CLAUDE_SIDE_PANEL_INSTANCE) */
  mine?: boolean;
}

/**
 * The window that started this process says so in CLAUDE_SIDE_PANEL_INSTANCE (its process id, set when it starts).
 * Only terminals of that window get it, and an old terminal keeps a stale value, so it is the second choice
 */
const startedBy = () => Number(process.env.CLAUDE_SIDE_PANEL_INSTANCE);

function ownersDir(): string {
  return path.join(dataDir(), 'owners');
}

const ownerFile = (claudePid: number) => path.join(ownersDir(), `${claudePid}.json`);

/** The ancestors of a process, nearest first, as far as `parentOf` can follow them (cycles and long chains are cut) */
export function ancestorsOf(pid: number, parentOf: (pid: number) => number | undefined, limit = 12): number[] {
  const chain: number[] = [];
  for (let p = parentOf(pid); p !== undefined && p > 0 && p !== pid && !chain.includes(p) && chain.length < limit; p = parentOf(p)) chain.push(p);
  return chain;
}

/**
 * The window that is an ancestor of a Claude process, looked up in the ancestors found by resolveOwner (nearest first).
 * The chain is remembered, not the window, so a window that registers late is still found. Cheap, so the hook can use it on every call
 */
export function cachedOwner(claudePid: number): number | undefined {
  if (!Number.isInteger(claudePid) || claudePid <= 0) return undefined;
  try {
    const { chain } = JSON.parse(fs.readFileSync(ownerFile(claudePid), 'utf8')) as { chain?: unknown };
    if (!isAlive(claudePid)) {
      fs.rmSync(ownerFile(claudePid), { force: true }); // A pid that is gone: do not trust what was found for it (a reused pid is caught by forgetOwner when its MCP server starts)
      return undefined;
    }
    if (!Array.isArray(chain)) return undefined;
    const windows = new Set(readInstances().map((i) => i.pid));
    return chain.find((pid): pid is number => typeof pid === 'number' && windows.has(pid));
  } catch {
    return undefined; // None yet, or damaged
  }
}

/** Something is remembered for this Claude already (even if no window was among its ancestors, as for a terminal) */
export function hasOwnerEntry(claudePid: number): boolean {
  return Number.isInteger(claudePid) && claudePid > 0 && fs.existsSync(ownerFile(claudePid));
}

/** Removes what was remembered for Claude processes that are gone */
function sweepOwners(): void {
  try {
    for (const name of fs.readdirSync(ownersDir())) {
      const pid = Number.parseInt(name, 10);
      const stale = name.endsWith('.lock') ? Date.now() - fs.statSync(path.join(ownersDir(), name)).mtimeMs > LOCK_MS : !isAlive(pid);
      if (Number.isNaN(pid) || stale) fs.rmSync(path.join(ownersDir(), name), { force: true });
    }
  } catch {
    // No directory yet
  }
}

/** Forgets what was remembered for this Claude: a new MCP server for a pid means any earlier entry belongs to another process */
export function forgetOwner(claudePid: number): void {
  fs.rmSync(ownerFile(claudePid), { force: true });
}

/** pid -> parent pid, from one call to the OS. Linux reads /proc instead. undefined when it could not be read */
function parentLookup(): Promise<((pid: number) => number | undefined) | undefined> {
  if (process.platform === 'linux') {
    return Promise.resolve((pid) => {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]); // After the command name in parentheses: state, then ppid
      } catch {
        return undefined;
      }
    });
  }
  const win = process.platform === 'win32';
  const command = win ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'ps';
  const args = win
    ? ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }']
    : ['-A', '-o', 'pid=,ppid='];
  return new Promise((resolve) => {
    execFile(command, args, { timeout: TABLE_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      const table = new Map<number, number>();
      if (!error) for (const line of String(stdout).split(/\r?\n/)) {
        const [pid, parent] = line.trim().split(/\s+/).map(Number);
        if (pid > 0 && parent >= 0) table.set(pid, parent);
      }
      resolve(table.size > 0 ? (pid) => table.get(pid) : undefined);
    });
  });
}

/** How long the process listing may take (a hook that runs it has 10 seconds in all, and gives up itself after 9) */
const TABLE_MS = 5000;
/** A lookup that has been running longer than this is taken to be dead */
const LOCK_MS = 15000;
/** How long to wait for another process that is already looking */
const WAIT_MS = 6000;

/**
 * Looks up which window started a Claude process and remembers it for cachedOwner. A Claude Code chat is started by the extension host
 * of its window, whose process id is the one the window writes in its discovery file. (A Claude in a terminal is not: terminals of all
 * windows share one process, so those rely on CLAUDE_SIDE_PANEL_INSTANCE.) The processes that need it (the MCP server and the hooks of
 * one session) run at the same time, so only one of them lists the processes and the others wait for its answer.
 * Listing processes takes about a second on Windows, so ask only when more than one window matches.
 * Returns false when the processes could not be listed (try again later)
 */
export async function resolveOwner(claudePid: number, lookup: typeof parentLookup = parentLookup): Promise<boolean> {
  if (!Number.isInteger(claudePid) || claudePid <= 0) return true;
  sweepOwners();
  fs.mkdirSync(ownersDir(), { recursive: true, mode: 0o700 });
  const lock = path.join(ownersDir(), `${claudePid}.lock`);
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch {
    // Someone else is looking: wait for the file they write
    for (const end = Date.now() + WAIT_MS; Date.now() < end && fs.existsSync(lock); ) await new Promise((r) => setTimeout(r, 100));
    return fs.existsSync(ownerFile(claudePid));
  }
  const release = () => fs.rmSync(lock, { force: true });
  process.once('exit', release); // A hook that is cut short must not leave its lock for the others to wait on
  try {
    const parentOf = await lookup();
    if (!parentOf) return false;
    const chain = ancestorsOf(claudePid, parentOf);
    writeAtomic(ownerFile(claudePid), JSON.stringify({ chain }), 0o600);
    // A Claude that was started through a wrapper (the MCP server) is asked about under a pid between it and the window too
    const windows = new Set(readInstances().map((i) => i.pid));
    const between = chain.slice(0, Math.max(0, chain.findIndex((pid) => windows.has(pid))));
    for (const pid of between) writeAtomic(ownerFile(pid), JSON.stringify({ chain: chain.slice(chain.indexOf(pid) + 1) }), 0o600);
    return true;
  } catch {
    return false;
  } finally {
    release();
    process.removeListener('exit', release);
  }
}

/**
 * Returns the windows that have cwd open: the one that started this Claude first (two windows can have the same folder open;
 * claudePid lets us ask who is its ancestor, see resolveOwner),
 * then those with deeper folders open first.
 * A window with no folder open is used only when it is the only candidate.
 * A Claude that was not started inside VSCode (see isInsideVSCode) gets no window at all: the pane is not for it.
 */
export function findInstances(cwd: string, insideVSCode: boolean, claudePid?: number): Match[] {
  if (!insideVSCode) return [];
  const all = readInstances();
  const owner = (claudePid === undefined ? undefined : cachedOwner(claudePid)) ?? startedBy();
  const realCwd = real(cwd);
  const depthOf = (folder: string) => {
    const target = real(folder);
    return contains(target, realCwd) || contains(folder, cwd) ? normalize(target).length : -1;
  };
  const matched = all
    .map((instance) => ({ instance, depth: Math.max(-1, ...instance.workspaceFolders.map(depthOf)), mine: instance.pid === owner }))
    .filter((m) => m.depth >= 0)
    .sort((a, b) => Number(b.mine) - Number(a.mine) || b.depth - a.depth);
  if (matched.length > 0) return matched;
  const usable = all.length === 1 && all[0].workspaceFolders.length === 0;
  return usable ? [{ instance: all[0], depth: -1 }] : [];
}
