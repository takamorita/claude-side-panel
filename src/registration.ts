import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { dataDir, isAlive } from './discovery';
import { writeAtomic } from './files';

const run = promisify(execFile);

export const SERVER_NAME = 'side-panel';
export const PERMISSION_RULE = `mcp__${SERVER_NAME}`;

interface ServerConfig {
  type: 'stdio';
  command: string;
  args: string[];
  env: Record<string, string>;
  alwaysLoad: boolean;
}

/** Put the server in a fixed place so its path does not change when the extension updates */
export function installServer(bundledServer: string): string {
  return install('server.js', fs.readFileSync(bundledServer));
}

/** Write a file into the data folder: launchers 0o700, everything else 0o600 (readable only by this user) */
function install(name: string, content: Buffer, mode = 0o600): string {
  const target = path.join(dataDir(), name);
  if (!fs.existsSync(target) || !fs.readFileSync(target).equals(content)) {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    writeAtomic(target, content, mode);
    if (process.platform !== 'win32') fs.chmodSync(target, mode); // writeAtomic keeps the mode of a file that already existed
  }
  return target;
}

/**
 * Whether a recorded VS Code runtime (an Electron executable run as Node) is still installed.
 * VS Code and VS Code Insiders (or VSCodium) share ~/.claude-side-panel and the Claude Code settings, and each has its own executable.
 * Whichever was recorded first is kept as long as it exists, so the two do not keep overwriting each other.
 */
function usableRuntime(file: unknown): file is string {
  try {
    return typeof file === 'string' && path.isAbsolute(file) && fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * VS Code Server's Node, e.g. ~/.vscode-server/cli/servers/Stable-<commit>/server/node or ~/.vscode-server/bin/<commit>/node.
 * Each update installs a new one next to the old, which can stay on disk for a while; group 1 is the installation (the server root).
 */
const SERVER_NODE = /^(.*[\\/]\.vscode-server(?:-insiders)?[\\/])(?:bin[\\/][^\\/]+|cli[\\/]servers[\\/][^\\/]+[\\/]server)[\\/]node$/;

/** Two Nodes of the same VS Code Server installation (an older and a newer version) */
const sameServer = (a: string, b: string) => {
  const x = SERVER_NODE.exec(a);
  const y = SERVER_NODE.exec(b);
  return !!x && !!y && x[1] === y[1];
};

const sh = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** The launcher used by the hook settings written before 0.9.4 (`cmd.exe /d /c <launcher>` or `/bin/sh <launcher>` with `args`) */
const legacyLauncher = () => path.join(dataDir(), process.platform === 'win32' ? 'hook.cmd' : 'hook.sh');

const RUNTIME_FILE = 'runtime.json';

/**
 * Install the hook itself and the launchers that run it with VS Code's own Node.
 * Hook settings cannot set environment variables, and VS Code's location changes on update, so the launchers are separate files.
 *
 * On Windows there are two launchers, because the hook command runs in different shells (see hookCommand):
 * `hook\run.cmd` for cmd.exe and PowerShell, and `hookrun` (a sh script) for Git Bash.
 * Git Bash cannot start a .cmd file whose path contains spaces or `&`, so it gets a script it runs itself.
 */
export function installHook(bundledHook: string): void {
  install('hook.js', fs.readFileSync(bundledHook));
  const recorded = readRuntime();
  // An older VS Code Server of the same installation is replaced even while its files remain
  const runtime = usableRuntime(recorded) && !sameServer(recorded, process.execPath) ? recorded : process.execPath;
  const unix = `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${sh(runtime)} "$(dirname "$0")/hook.js"\n`;
  if (process.platform === 'win32') {
    // Only the runtime path is written into the file; %~dp0 is resolved in Unicode, so the data folder needs no code page
    const nonAscii = /[^\x00-\x7f]/.test(runtime);
    const windows = [
      '@echo off',
      'setlocal DisableDelayedExpansion', // so ! in the paths stays literal even where delayed expansion is on by default
      'set ELECTRON_RUN_AS_NODE=1',
      // Read the following line as UTF-8, and restore the code page afterwards (it is shared with the console)
      ...(nonAscii ? [`for /f "tokens=2 delims=:." %%c in ('chcp') do set "CLAUDE_SIDE_PANEL_CP=%%c"`, 'chcp 65001 >nul'] : []),
      // Inside double quotes only % is special in a batch file. %~dp0 (this folder) is expanded once and not parsed again
      `"${runtime.replaceAll('%', '%%')}" "%~dp0..\\hook.js"`,
      ...(nonAscii ? ['chcp %CLAUDE_SIDE_PANEL_CP% >nul'] : []),
      '',
    ].join('\r\n');
    install(path.join('hook', 'run.cmd'), Buffer.from(windows), 0o700);
    install('hookrun', Buffer.from(unix), 0o700);
  } else {
    install('hook.sh', Buffer.from(unix), 0o700);
  }
  install(RUNTIME_FILE, Buffer.from(`${JSON.stringify({ runtime })}\n`));
}

function readRuntime(): string | undefined {
  try {
    const { runtime } = JSON.parse(fs.readFileSync(path.join(dataDir(), RUNTIME_FILE), 'utf8'));
    return typeof runtime === 'string' ? runtime : undefined;
  } catch {
    return undefined;
  }
}

/** The Side Panel folder path contains characters that cannot be written safely into the hook command */
export class UnsupportedPathError extends Error {
  constructor(readonly folder: string) {
    super(`The hooks cannot be set up because the path of ${folder} contains $, \`, a double quote or two or more % signs, or is a network (UNC) path.`);
  }
}

/**
 * The hook command, as one string with no `args`.
 * Claude Code runs a command without `args` through a shell: sh on macOS and Linux, and on Windows Git Bash,
 * or PowerShell when Git Bash is not installed. Claude Code before 2.1.139 and VS Code's chat.useClaudeHooks also ignore `args`,
 * and the latter may use cmd.exe. Whatever the shell, this string runs only our launcher, which reads the event JSON from
 * standard input; no shell is left reading standard input as commands.
 *
 * Windows: `C:"/Users/me/.claude-side-panel/hook"\run`
 * - Git Bash removes the quotes and the backslash: it runs `C:/Users/me/.claude-side-panel/hookrun` (a sh script)
 * - cmd.exe and PowerShell keep the backslash: they run `C:/Users/me/.claude-side-panel/hook\run`, found as `hook\run.cmd`
 *   (PowerShell runs a command that starts with a bare word; a command starting with a quote would only be a string)
 * Inside the double quotes `&`, `^`, `(`, `)`, `;`, spaces, a single `%` and non-ASCII letters are literal in all three shells.
 * `$`, `` ` ``, a double quote (and PowerShell's curly double quotes) and `%NAME%` are not, so paths containing `$`, `` ` ``,
 * a double quote or two or more `%` are refused, and so are network (UNC) paths, which have no drive letter to start with.
 */
export function hookCommand(): string {
  if (process.platform !== 'win32') return `/bin/sh ${sh(path.join(dataDir(), 'hook.sh'))}`;
  const base = path.resolve(dataDir(), 'hook').replaceAll('\\', '/');
  if (!/^[A-Za-z]:\//.test(base) || /[\x00-\x1f$`"\u201c-\u201e]|%.*%/.test(base)) throw new UnsupportedPathError(dataDir());
  return `${base.slice(0, 2)}"${base.slice(2)}"\\run`;
}

/** The current hook command, or undefined when this folder cannot have one (then only older forms can be ours) */
function currentHookCommand(): string | undefined {
  try {
    return hookCommand();
  } catch {
    return undefined;
  }
}

/**
 * Hooks used for Claude's activity display (state, running tools, subagents, context size). The value is the matcher
 * (undefined means all). The display needs before and after every tool.
 */
const HOOK_EVENTS: Record<string, string | undefined> = {
  PreToolUse: undefined,
  PostToolUse: undefined,
  PostToolUseFailure: undefined,
  SessionStart: undefined,
  SessionEnd: undefined,
  UserPromptSubmit: undefined,
  Notification: 'permission_prompt|idle_prompt',
  Stop: undefined,
  StopFailure: undefined,
  PreCompact: undefined,
  SubagentStart: undefined,
  SubagentStop: undefined,
};

/** Events earlier versions hooked for the work log (to-dos). They are removed when found, and never added */
const LEGACY_EVENTS = ['TaskCreated', 'TaskCompleted'];

interface Hook {
  command?: unknown;
  args?: unknown;
}

interface HookGroup {
  matcher?: string;
  hooks?: Hook[];
}

/** This version's form: the command string alone */
const isCurrent = (hook: Hook | null, command: string | undefined) =>
  command !== undefined && hook?.args === undefined && hook?.command === command;

/** Ours in this version's form or in the older form with `args`, which is replaced or removed too */
function isOurs(hook: Hook | null, command: string | undefined): boolean {
  if (Array.isArray(hook?.args)) return hook.args.at(-1) === legacyLauncher();
  return isCurrent(hook, command);
}

const hasOurs = (groups: unknown, command: string | undefined) =>
  Array.isArray(groups) && (groups as HookGroup[]).some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isOurs(h, command)));

/**
 * Whether this version's hooks are set for every event, in this version's form.
 * False if only an older version's are (starting again replaces them)
 */
export function hasHooks(): boolean {
  try {
    const command = currentHookCommand();
    const hooks = readSettings().settings.hooks ?? {};
    if (LEGACY_EVENTS.some((event) => hasOurs(hooks[event], command))) return false; // Starting again removes them
    return Object.entries(HOOK_EVENTS).every(([event, matcher]) =>
      Array.isArray(hooks[event]) &&
      (hooks[event] as HookGroup[]).some((g) => g?.matcher === matcher && Array.isArray(g.hooks) && g.hooks.some((h) => isCurrent(h, command))));
  } catch {
    return false;
  }
}

/** Whether this hook is installed anywhere, including older versions */
export function anyHooks(): boolean {
  try {
    const command = currentHookCommand();
    return Object.values(readSettings().settings.hooks ?? {}).some((groups) => hasOurs(groups, command));
  } catch {
    return false;
  }
}

/** Add or remove only our activity hooks (including those in the older form). Other hooks are left untouched. */
export function setHooks(enabled: boolean): void {
  // Adding needs a command this folder can have (throws UnsupportedPathError otherwise); removing does not
  const command = enabled ? hookCommand() : currentHookCommand();
  const isOursHook = (h: Hook | null) => isOurs(h, command);
  updateSettings((settings) => {
    if (settings.hooks !== undefined && (typeof settings.hooks !== 'object' || settings.hooks === null || Array.isArray(settings.hooks))) {
      throw new Error(`${settingsFile()}: hooks is not an object.`);
    }
    const hooks: Record<string, HookGroup[]> = { ...settings.hooks };
    let changed = false;
    for (const event of [...Object.keys(HOOK_EVENTS), ...LEGACY_EVENTS]) {
      const matcher = HOOK_EVENTS[event];
      const before = hooks[event] ?? [];
      if (!Array.isArray(before)) throw new Error(`${settingsFile()}: hooks.${event} is not an array.`);
      const others = before.flatMap((g) => {
        if (!Array.isArray(g?.hooks) || !g.hooks.some(isOursHook)) return [g];
        const rest = g.hooks.filter((h) => !isOursHook(h));
        return rest.length ? [{ ...g, hooks: rest }] : [];
      });
      const ours = { matcher, hooks: [{ type: 'command', command, async: true, timeout: 10 }] };
      const after = enabled && event in HOOK_EVENTS ? [...others, ours] : others;
      if (JSON.stringify(after) === JSON.stringify(before)) continue;
      changed = true;
      if (after.length) hooks[event] = after;
      else delete hooks[event];
    }
    if (Object.keys(hooks).length) settings.hooks = hooks;
    else delete settings.hooks;
    return changed;
  });
}

/**
 * Replace hooks set up by an earlier version (the `args` form, which a program ignoring `args` hands to a shell) with this
 * version's form. Called on activation after installHook. Never throws:
 * - 'migrated': replaced (on Windows the old launcher hook.cmd is deleted afterwards)
 * - 'removed': this folder path cannot have the new form (UnsupportedPathError), so the hooks were removed instead
 * - 'failed': anything else, e.g. a broken settings.json; the old hooks stay and the next activation tries again
 * - 'none': nothing to do
 */
export function migrateHooks(): 'none' | 'migrated' | 'removed' | 'failed' {
  try {
    if (!anyHooks() || hasHooks()) return 'none';
    try {
      setHooks(true);
    } catch (e) {
      if (!(e instanceof UnsupportedPathError)) throw e;
      setHooks(false);
      return 'removed';
    }
    if (process.platform === 'win32') fs.rmSync(legacyLauncher(), { force: true });
    return 'migrated';
  } catch (e) {
    console.error('Side Panel: could not replace the hooks of an earlier version', e);
    return 'failed';
  }
}

/** Use VS Code itself as Node so this works even where Node.js is not installed */
export function serverConfig(serverPath: string): ServerConfig {
  return {
    type: 'stdio',
    command: process.execPath,
    args: [serverPath],
    env: { ELECTRON_RUN_AS_NODE: '1' },
    alwaysLoad: true,
  };
}

function userConfigFile(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  return dir ? path.join(dir, '.claude.json') : path.join(os.homedir(), '.claude.json');
}

function settingsFile(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
}

/** Read the file even if it starts with a mark (BOM) added by Notepad and the like, or is empty */
function readSettings(): { text: string; settings: Record<string, any> } {
  const file = settingsFile();
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const body = text.replace(/^\uFEFF/, '').trim();
  let settings: unknown;
  try {
    settings = body ? JSON.parse(body) : {};
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
    throw new Error(`${file}: the top level is not an object.`);
  }
  return { text, settings };
}

/** Write only when change returns true. If Claude Code or another program changed the file just before writing, read it again and retry. */
function updateSettings(change: (settings: Record<string, any>) => boolean): boolean {
  const file = settingsFile();
  for (let i = 0; i < 5; i++) {
    const { text, settings } = readSettings();
    if (!change(settings)) return false;
    if (readSettings().text !== text) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, `${JSON.stringify(settings, null, 2)}\n`);
    return true;
  }
  throw new Error(`${file}: another program keeps changing this file.`);
}

/** Throw when the file cannot be read. Mistaking that for "not registered" would clean up while leaving the registration in place. */
export function registeredConfig(): Partial<ServerConfig> | undefined {
  const file = userConfigFile();
  if (!fs.existsSync(file)) return undefined;
  const body = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
  try {
    return body ? JSON.parse(body)?.mcpServers?.[SERVER_NAME] : undefined;
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
}

/** For display on screen */
export function isRegistered(): boolean {
  try {
    return registeredConfig() !== undefined;
  } catch {
    return false;
  }
}

/**
 * 'current' also when the registration runs the server with another VS Code that is still installed
 * (e.g. registered by VS Code Insiders while this is VS Code), so the two do not keep re-registering it in turn.
 * It is fixed only when that executable no longer exists.
 */
export function registrationStatus(config: ServerConfig): 'none' | 'outdated' | 'current' {
  const current = registeredConfig();
  if (!current) return 'none';
  const same =
    (current.command === config.command || (usableRuntime(current.command) && !sameServer(current.command, config.command))) &&
    JSON.stringify(current.args) === JSON.stringify(config.args) &&
    JSON.stringify(current.env) === JSON.stringify(config.env);
  return same ? 'current' : 'outdated';
}

const mcp = (claude: string, ...args: string[]) =>
  run(claude, ['mcp', ...args], { windowsHide: true, timeout: 30_000 });
const add = (claude: string, config: object) =>
  mcp(claude, 'add-json', '--scope', 'user', SERVER_NAME, JSON.stringify(config));
const remove = (claude: string) => mcp(claude, 'remove', '--scope', 'user', SERVER_NAME);

/** If another window is in the middle of replacing the registration, check after it finishes */
export function settledStatus(config: ServerConfig): Promise<ReturnType<typeof registrationStatus>> {
  return exclusively(async () => registrationStatus(config));
}

/** Leave registration to Claude Code's own CLI; do not edit ~/.claude.json directly */
export function register(claude: string, config: ServerConfig): Promise<void> {
  return exclusively(async () => {
    const before = registeredConfig();
    if (registrationStatus(config) === 'current') return; // another window already did it
    try {
      if (before) await remove(claude);
      await add(claude, config);
    } catch (e) {
      if (before && !registeredConfig()) await add(claude, before).catch(() => {}); // don't leave the registration lost
      throw e;
    }
  });
}

export function unregister(claude: string): Promise<void> {
  return exclusively(async () => {
    if (registeredConfig()) await remove(claude);
  });
}

const LOCK_STALE_MS = 100_000;

/** A lock left by a window that closed in the middle of replacing the registration */
function isStale(lock: string): boolean {
  try {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    return (pid > 0 && !isAlive(pid)) || Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false; // it was just removed
  }
}

/** After an update, every open window tries to fix the registration at once, so run them one at a time */
async function exclusively<T>(work: () => Promise<T>): Promise<T> {
  const lock = path.join(dataDir(), 'register.lock');
  fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_STALE_MS * 2;
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (e) {
      // On Windows, a file that is being deleted gives EPERM
      if (!['EEXIST', 'EPERM', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '') || Date.now() > deadline) throw e;
      if (isStale(lock)) fs.rmSync(lock, { force: true });
      else await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  try {
    return await work();
  } finally {
    try {
      if (Number(fs.readFileSync(lock, 'utf8')) === process.pid) fs.rmSync(lock, { force: true }); // Not one that another window made after breaking ours as stale
    } catch {
      // Already gone
    }
  }
}

/** Allow only this server's tools to be used without prompts (or undo that). Returns true if the settings changed. */
export function setPermission(allowed: boolean): boolean {
  return updateSettings((settings) => {
    if (settings.permissions !== undefined && (typeof settings.permissions !== 'object' || settings.permissions === null || Array.isArray(settings.permissions))) {
      throw new Error(`${settingsFile()}: permissions is not an object.`);
    }
    const allow: string[] = settings.permissions?.allow ?? [];
    if (!Array.isArray(allow)) throw new Error(`${settingsFile()}: permissions.allow is not an array.`);
    if (allow.includes(PERMISSION_RULE) === allowed) return false;
    settings.permissions = {
      ...settings.permissions,
      allow: allowed ? [...allow, PERMISSION_RULE] : allow.filter((r) => r !== PERMISSION_RULE),
    };
    return true;
  });
}

/** The Claude Code executable. Prefer the one bundled with the official extension; otherwise search PATH. */
export function findClaude(claudeExtensionPath: string | undefined): string | undefined {
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const candidates = [
    ...(claudeExtensionPath ? [path.join(claudeExtensionPath, 'resources', 'native-binary', exe)] : []),
    // A relative PATH entry would resolve against whatever folder this runs in, so only absolute ones count
    ...(process.env.PATH ?? '').split(path.delimiter).filter((dir) => dir && path.isAbsolute(dir)).flatMap((dir) => [
      path.join(dir, exe),
      // The Windows version installed with npm has only a .cmd on PATH; the real file is under here
      path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', exe),
    ]),
    path.join(os.homedir(), '.local', 'bin', exe),
  ];
  return candidates.find((file) => fs.existsSync(file));
}
